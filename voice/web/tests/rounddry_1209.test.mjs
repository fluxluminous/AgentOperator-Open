// The round ran dry (Dec 9, 2026, 9:03 to 9:06 PM, his iPhone, round 263d7f73). Casey, 9:05 PM, in
// The Surveyor's session with the round on: [the owner's words, omitted]
//
// 
// What the logs show (voice/bridge/logs/client.log; ~/.agentoperator/fleet/live-rounds.jsonl):
//   8:57 to 9:00 PM  every ready opening was presented and answered (TideOS, COMETS-BLUEMAC, DeskBot,
//                    okrbot, ProChat, DemoBot, sketch2cnc): all "used"; none was asked again (the
//                    prepare message only said "you may call round_ready again"; the bridge's
//                    ASK_AGAIN_S kept a start from asking a used agent for 10 minutes; the page posted
//                    only agents it had never asked).
//   9:02:57 PM  he tapped The Surveyor's row (its opening n 2 ready since 8:57:27, no loop id);
//   9:03:17 PM  his plain message there; the page held its opening "talking" (60 s talk hold).
//   9:04:08 PM  skip at DeskBot: moved to The Surveyor kind "answer" (its reply to his message, read
//               in full), its opening still held; loop-items at 9:04:20 PM then named it
//               "OperatorLab@redmac/L-196" (the opening carried its first stored loop's ref).
//   9:04:38 PM  his send there: "stay own-words" (the next stop was that agent's own opening), then
//               "empty"; 9:05:21 PM "empty" again. rapid-count: 9 loops on 4 agents, nothing ready.
// Each test names what failed on the code before. Fakes only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as LR from "../liveround.js";
import { createLoopFeed } from "../loopfeed.js";
import { decide, roundComplete } from "../rapidfire.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const body = (fn) => app.slice(app.indexOf(fn), app.indexOf("\n}\n", app.indexOf(fn)));
const AT = new Date(2026, 11, 9, 21, 3, 17).getTime();

const DEV = "4931ef6d", COMETS = "1cd163a3", FLOW = "5b0391fe", BIZ = "09c2d4bb", AIMS = "f3375cd8";
const loop = (agent, sid, id, machine = "redmac") => ({ ref: `${agent}@${machine}/${id}`, id, agent, machine, sid, line: `${agent} ${id} stored line?`, title: `${id} title`, source: "question", sig: `s-${id}`, due: "", since: "2026-12-08" });
const ITEMS = [
  loop("OperatorLab", DEV, "L-196"), loop("OperatorLab", DEV, "L-208"),
  loop("COMETS-BLUEMAC", COMETS, "L-6", "bluemac"), loop("COMETS-BLUEMAC", COMETS, "L-3", "bluemac"),
  loop("TideOS", FLOW, "L-12", "bluemac"), loop("DeskBot", BIZ, "L-56", "goldmac"), loop("DeskBot", BIZ, "L-59", "goldmac"),
  loop("okrbot", AIMS, "L-102", "goldmac"), loop("okrbot", AIMS, "L-103", "goldmac"),
];
const OPENING = "The Surveyor here. At 7:27 tonight, when the app wouldn't connect after the update, was that on your phone, on bluemac, or both?";

function bridge(agents) {
  const calls = [];
  let view = { ok: true, on: true, round: { id: "263d7f73" }, ready_s: 75, agents };
  const fetcher = async (path, opts = {}) => {
    const b = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ path, body: b });
    if (path === "api/round/start") return { ok: true, status: 200, json: async () => ({ ...view, asked: [] }) };
    if (path === "api/round") return { ok: true, status: 200, json: async () => view };
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  return { calls, fetcher, set: (a) => (view = { ...view, agents: a }) };
}
const used = (sid, agent, n, loopId) => ({ session_id: sid, agent, status: "used", n, loop: loopId, round: "263d7f73", opening: `${agent} here. Q${n}?` });

// ---------- fault 1: nothing asked an answered agent for its next opening ----------
test("1: his answer asks the agent for its next opening; the agent counts as preparing (old: used, nobody waited)", async () => {
  let t = AT;
  const b = bridge([used(COMETS, "COMETS-BLUEMAC", 2, "L-9"), used(FLOW, "TideOS", 1, "L-12"), used(BIZ, "DeskBot", 2, "L-59"), used(AIMS, "okrbot", 1, "L-102")]);
  const L = LR.createLiveRound({ fetcher: b.fetcher, now: () => t });
  await L.sync(true);
  assert.equal(L.waiting(), 0); // 9:04 PM: nine loops, nobody ready, nobody preparing
  L.answered(BIZ, 2);
  assert.equal(L.agents()[BIZ].status, "asked");
  assert.equal(L.waiting(), 1, "the round waits calmly for DeskBot's next opening");
  // A view read before the bridge took his answer still says used: kept asked for the bridge's wait.
  t += 4000;
  await L.sync(true);
  assert.equal(L.agents()[BIZ].status, "asked");
  t += LR.READY_S * 1000;
  await L.sync(true);
  assert.equal(L.agents()[BIZ].status, "used"); // past the wait: the bridge's word again
  // The note on his answer asks for it in the same turn (no second message behind its turn).
  const note = LR.liveNote({ opening: "DeskBot here. Q2?", id: "L-59" });
  assert.match(note, /in this same turn, call round_ready with your next opening/);
  assert.match(note, /round_ready\(nothing=true\)/);
  assert.doesNotMatch(note, /He is with you live/); // he moves on at his send (Dec 9, 7:50 PM)
});

test("1: running low, the agents with loops and no stop waiting are posted again (old: only never-asked agents, more())", async () => {
  let t = AT;
  const b = bridge([used(COMETS, "COMETS-BLUEMAC", 2, "L-9"), used(FLOW, "TideOS", 1, "L-12"), { session_id: DEV, agent: "OperatorLab", status: "ready", n: 2, opening: OPENING, round: "263d7f73" }]);
  const L = LR.createLiveRound({ fetcher: b.fetcher, now: () => t });
  await L.begin([{ session_id: COMETS }, { session_id: FLOW }, { session_id: DEV }], "tap");
  const stops = LR.stopsFor(ITEMS, { now: AT });
  assert.equal(LR.REFILL_BELOW, 3);
  assert.equal(await L.refill(stops, 3), false, "three ready ahead: nothing posted");
  assert.equal(await L.refill(stops, 0), true);
  const post = b.calls.filter((c) => c.path === "api/round/start").pop().body;
  assert.equal(post.why, "refill");
  assert.equal(post.fresh, false);
  assert.deepEqual(post.stops.map((x) => x.session_id).sort(), [AIMS, BIZ, COMETS, FLOW].sort()); // not DEV: it is ready
  assert.equal(await L.refill(stops, 0), false, "at most every REFILL_MS");
  t += LR.REFILL_MS;
  assert.equal(await L.refill(stops, 0), true);
  // The page calls it each tick with the round's queue (app.js rapidTick, rapidLiveRefill).
  assert.match(body("function rapidTick("), /rapidLiveRefill\(q0\)/);
  assert.match(body("function rapidLiveRefill("), /LIVE_REFILL_BELOW/);
});

// ---------- fault 2: the ready opening lost to the agent's reply stop ----------
async function feedAt(view) {
  let t = AT;
  const f = createLoopFeed({ on: () => true, round: () => true, now: () => t, live: () => view, fetcher: async () => ({ ok: true, json: async () => ({ on: true, items: ITEMS }) }) });
  await f.tick(true);
  f.newRound();
  return { f, tick: (ms) => (t += ms) };
}

test("2: his plain message never holds the agent's ready opening; it wins over the agent's reply stop (old: kind answer)", async () => {
  const view = { agents: { [DEV]: { status: "ready", opening: OPENING, n: 2, loop: "", round: "263d7f73" } }, here: "", rid: "263d7f73" };
  const { f, tick } = await feedAt(view);
  f.answer(DEV, "a plain message at its row", null); // 9:03:17 PM, by row: talked
  tick(51000); // 9:04:08 PM
  const reply = { sid: DEV, kind: "answer", needs: true, key: "answer:08b5ee0aa605", turn: "08b5ee0aa605", texts: ["its reply to him"] };
  const q = f.merge([reply], { activeId: BIZ });
  assert.deepEqual(q.map((c) => c.kind), ["loop"], "its own opening, not its reply (old: ['answer'])");
  assert.equal(q[0].text, OPENING);
  assert.equal(q[0].loop.live, true);
});

test("2: an opening with no loop id, or an id the stored loops lack, keeps its own id; no stored title rides with it", async () => {
  const view = { agents: {
    [DEV]: { status: "ready", opening: OPENING, n: 2, loop: "", round: "263d7f73" },
    [BIZ]: { status: "ready", opening: "DeskBot here. Q2?", n: 2, loop: "L-77", round: "263d7f73" },
    [AIMS]: { status: "ready", opening: "okrbot here. Q?", n: 1, loop: "L-103", round: "263d7f73" },
  }, here: "", rid: "263d7f73" };
  const { f } = await feedAt(view);
  const q = f.merge([], { activeId: FLOW });
  const by = Object.fromEntries(q.map((c) => [c.sid, c.loop]));
  assert.deepEqual([by[DEV].ref, by[DEV].id, by[DEV].title], [`live:${DEV}`, "", undefined]); // old: OperatorLab@redmac/L-196, L-196, "L-196 title"
  assert.deepEqual([by[BIZ].ref, by[BIZ].id], [`live:${BIZ}`, "L-77"]); // old: DeskBot@goldmac/L-56, L-56
  assert.deepEqual([by[AIMS].ref, by[AIMS].id], ["okrbot@goldmac/L-103", "L-103"]); // a matching loop: as before
  // The app note on his answer names no loop it was not about.
  const visit = { sid: DEV };
  f.arrived(q.find((c) => c.sid === DEV), visit);
  const sent = f.answer(DEV, "Both.", visit, { name: "Casey" });
  assert.match(sent, /^Both\.\n\(App note: Casey is answering the opening you gave for Lightning round: "The Surveyor here\./);
  assert.doesNotMatch(sent, /L-196|stored line/);
});

// ---------- fault 3: held after his send ("own-words") ----------
test("3: his send never waits for the agent he is at; another agent's stop takes him at once (old: own-words)", () => {
  const own = { sid: DEV, kind: "loop", loop: { live: true } };
  const other = { sid: BIZ, kind: "loop", loop: { live: true } };
  const visit = { sid: DEV, by: "rapid", kind: "answer", sentAt: AT + 81000 };
  const f = { on: true, visible: true, here: true, settled: true, activeId: DEV, visit, committed: true, sending: true };
  assert.deepEqual(decide({ ...f, queue: [own] }), { act: "stay", why: "empty" }); // 9:04:38 PM; old: own-words
  assert.deepEqual(decide({ ...f, queue: [own, other] }), { act: "move", to: BIZ }); // old: own-words
  assert.deepEqual(decide({ ...f, loopWait: true, queue: [own, other] }), { act: "move", to: BIZ }); // old: loop-answer
  // A new press still holds him (he is talking again).
  assert.deepEqual(decide({ ...f, pressing: true, queue: [other] }), { act: "stay", why: "talking" });
  // He stayed (nobody else ready), his send is behind him: the next stop takes him with no settle wait
  // (old: "settling" at a reply stop; only a live stop skipped it).
  const later = { ...f, committed: false, sending: false, settled: false, visit: { ...visit, answeredAt: AT + 82000 }, queue: [other] };
  assert.deepEqual(decide(later), { act: "move", to: BIZ });
  assert.deepEqual(decide({ ...later, playing: { kind: "reply" } }), { act: "stay", why: "playing" }); // its reply plays to its end
});

// ---------- fault 4: what he hears when nothing is ready ----------
test("4: after his send with nothing ready: the round waits while an agent prepares, says caught up when none does", async () => {
  const b = bridge([{ ...used(DEV, "OperatorLab", 2, ""), opening: OPENING }]);
  const L = LR.createLiveRound({ fetcher: b.fetcher, now: () => AT });
  await L.sync(true);
  const f = { on: true, visible: true, here: true, settled: true, activeId: DEV, committed: true, queue: [], visit: { sid: DEV, by: "rapid" } };
  assert.equal(roundComplete({ ...f, preparing: L.waiting() }, true), true, "nobody preparing: caught up");
  L.answered(DEV, 2);
  assert.equal(roundComplete({ ...f, preparing: L.waiting() }, true), false, "it prepares its next: the calm wait (old: caught up at once)");
  // The calm wait is the existing one (thinking sound, liveWaitTick), no new sound or look.
  assert.match(body("function liveWaitTick("), /f\.preparing > 0/);
});

test("4: his next opening at the agent he is at is a stop in place once nobody else is ready (old: left out as here)", async () => {
  const view = { agents: { [DEV]: { status: "ready", opening: "The Surveyor again. Q3?", n: 3, loop: "", round: "263d7f73" } }, here: DEV, hereN: 2, rid: "263d7f73" };
  const { f } = await feedAt(view);
  const q = f.merge([], { activeId: DEV, current: { sid: DEV } });
  assert.deepEqual(q.map((c) => [c.sid, c.text]), [[DEV, "The Surveyor again. Q3?"]]);
  view.hereN = 3; // the opening he is at: never offered again
  assert.deepEqual(f.merge([], { activeId: DEV, current: { sid: DEV } }), []);
  assert.match(body("function liveFeedView("), /hereN:/);
});
