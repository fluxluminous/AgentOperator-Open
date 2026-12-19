// The live Lightning round (L-240, Dec 9, 2026; liveround.js).
// and
// "Yes, please." to retiring the canned lines. Every agent with loops
// is asked to prepare when he turns the round on; he is brought only to ready agents; the stop says the
// agent's own opening; his answer carries it as the app note; he stays while they talk. Fakes only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { stopsFor, liveItems, liveNote, liveAnswerText, openingTurn, createLiveRound, liveOwn, ownPrepare, READY_S, START_HOLD_MS, RETRY_MS } from "../liveround.js";
import * as LR from "../liveround.js";
import { createLoopFeed } from "../loopfeed.js";
import { loopEntries, loopKey, armFor, withLoops } from "../loopround.js";
import { decide, roundComplete } from "../rapidfire.js";
import { APP_NOTE_RE } from "../receipts.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f) => readFileSync(join(here, "..", f), "utf8");
const NOW = Date.parse("2026-12-09T16:00:00");

const items = () => [
  { ref: "DeskBot@redmac/L-3", id: "L-3", agent: "DeskBot", machine: "redmac", sid: "biz", line: "Matte or gloss?", sig: "s3", title: "Board finish", since: "2026-12-01", source: "question", refreshed: true },
  { ref: "DeskBot@redmac/L-4", id: "L-4", agent: "DeskBot", machine: "redmac", sid: "biz", line: "Budget?", sig: "s4", title: "Booth budget", since: "2026-12-02", source: "question" },
  { ref: "Flex@bluemac/L-9", id: "L-9", agent: "Flex", machine: "bluemac", sid: "flex", line: "Ship it?", sig: "s9", title: "Release", due: "2026-12-09", since: "2026-12-05" },
  { ref: "Op@redmac/L-1", id: "L-1", agent: "Op", machine: "redmac", sid: "op", line: "x?", sig: "s1" },
  { ref: "Held@redmac/L-2", id: "L-2", agent: "Held", machine: "redmac", sid: "held", line: "y?", sig: "s2", ctx_held: true },
  { ref: "Gone@redmac/L-5", id: "L-5", agent: "Gone", machine: "redmac", sid: null, line: "z?", sig: "s5" },
];

test("stopsFor: one stop per agent with its loops, the round's exclusions left out", () => {
  const stops = stopsFor(items(), { skip: (it) => it.agent === "Op", pending: { "Flex@bluemac/L-9": { sig: "s9", at: NOW - 1000 } }, now: NOW, nameOf: (sid) => (sid === "biz" ? "Desk Bot" : "") });
  // since (Dec 10): an old loop is marked in the prepare message, so its agent leads with it.
  assert.deepEqual(stops, [{ session_id: "biz", name: "Desk Bot", agent: "DeskBot", machine: "redmac", loops: [{ id: "L-3", title: "Board finish", since: "2026-12-01" }, { id: "L-4", title: "Booth budget", since: "2026-12-02" }] }]);
  assert.equal(stopsFor(items(), { canGo: (sid) => sid !== "biz", skip: (it) => it.agent === "Op", now: NOW })[0].session_id, "flex");
});

test("liveItems: only ready agents, one each, the line is the agent's own opening", () => {
  const agents = {
    biz: { status: "ready", opening: "DeskBot here. Booth budget: five or ten thousand?", n: 2, loop: "L-4", round: "r1" },
    flex: { status: "asked" },
    op: { status: "nothing" },
  };
  const out = liveItems(items(), agents);
  assert.equal(out.length, 1);
  const it = out[0];
  assert.equal(it.ref, "DeskBot@redmac/L-4"); // the loop it chose
  assert.equal(it.line, "DeskBot here. Booth budget: five or ten thousand?");
  assert.equal(it.live, true);
  assert.equal(it.live_n, 2);
  assert.equal(it.rid, "r1");
  assert.equal(it.source, "live");
  assert.equal(it.refreshed, undefined);
  // An unknown loop id: its own id and a ref of its own (Dec 9, 9:05 PM; until then the agent's first
  // stored loop, L-3, carried it). The agent he is at a live stop with: left out.
  const unk = liveItems(items(), { biz: { status: "ready", opening: "Hi.", n: 1, loop: "L-77" } })[0];
  assert.deepEqual([unk.id, unk.ref, unk.title], ["L-77", "live:biz", ""]);
  assert.deepEqual(liveItems(items(), { biz: { status: "ready", opening: "Hi.", n: 1 } }, { here: "biz" }), []);
  assert.deepEqual(liveItems(items(), { biz: { status: "used", opening: "Hi.", n: 1 } }), []);
  assert.deepEqual(liveItems(items(), { biz: { status: "ready", opening: "  ", n: 1 } }), []);
});

test("a live opening is its own stop: never held by an older answer to the stored loop, each new one a new key", () => {
  const [it] = liveItems(items(), { biz: { status: "ready", opening: "DeskBot here. Q?", n: 1, loop: "L-3" } });
  const pending = { [it.ref]: { sig: it.sig, at: NOW - 1000 } }; // he answered the stored L-3 an hour ago
  const { entries } = loopEntries([it], { now: NOW, pending });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].text, "DeskBot here. Q?");
  assert.deepEqual(entries[0].loop.live, true);
  assert.equal(entries[0].loop.n, 1);
  assert.notEqual(loopKey(it), loopKey({ ...it, live_n: 2 }));
  const a = armFor(entries[0], { sid: "biz" }, NOW);
  assert.equal(a.live, true);
  assert.equal(a.line, "DeskBot here. Q?");
});

test("liveNote: one agent-only line that quotes the opening, hidden from his bubble", () => {
  const note = liveNote({ name: "Casey", opening: "DeskBot here.\nMatte or gloss?", id: "L-3" });
  assert.equal(note, '(App note: Casey is answering the opening you gave for Lightning round (L-3): "DeskBot here. Matte or gloss?". He moves on to the next agent as soon as he has sent this, so keep your reply short: it waits in this chat. Then, in this same turn, call round_ready with your next opening (anything more you need from him on this, or the most important other loop that still needs him), or round_ready(nothing=true) if nothing does; he gets it on a later pass. If he asked you something, your answer and the question still open are one piece: put the answer in that next opening, a sentence or two, then only the open question in a few words (for example \"Still open: now, or wait?\"), write no separate reply to it, and never say your last opening again.)');
  const t = liveAnswerText("Gloss.", note);
  assert.equal(t, `Gloss.\n${note}`);
  assert.equal(t.replace(APP_NOTE_RE, ""), "Gloss.");
  assert.equal(liveAnswerText(t, note), t);
  assert.equal(liveNote({ opening: "" }), "");
  assert.ok(!note.includes("[loop"));
});

test("openingTurn matches the bridge's turn id rule", () => {
  const t = openingTurn("ab12cd34", "0f1e2d3c-0000-e91b-bf92-0d74a836cf52", 3);
  assert.equal(t, "round-ab12cd34-0f1e2d3c-3");
  assert.match(t, /^round-[A-Za-z0-9]{1,16}-[A-Za-z0-9_-]{1,12}-\d{1,4}$/);
  assert.equal(openingTurn("", "x", 0), "round-r-x-1");
});

function fakeBridge() {
  const calls = [];
  let view = { ok: true, on: true, round: { id: "r1" }, ready_s: 75, agents: [] };
  const fetcher = async (path, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : null;
    calls.push({ path, body });
    if (path === "api/round/start") return { ok: true, status: 200, json: async () => ({ ...view, asked: (body.stops || []).map((x) => x.session_id) }) };
    if (path === "api/round") return { ok: true, status: 200, json: async () => view };
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  return { calls, fetcher, set: (v) => (view = { ...view, ...v }) };
}

test("createLiveRound: begin, sync, event, landed, answered, end; logs every step", async () => {
  let t = NOW;
  const logs = [];
  const b = fakeBridge();
  const L = createLiveRound({ fetcher: b.fetcher, clog: (ev, f) => logs.push([ev, f]), now: () => t, device: "dev" });
  L.hold();
  assert.equal(L.waiting(), 1); // the round waits for the start (no "complete" meanwhile)
  b.set({ agents: [{ session_id: "biz", agent: "DeskBot", status: "asked", asked_s: 0 }, { session_id: "flex", agent: "Flex", status: "asked", asked_s: 0 }] });
  assert.equal(await L.begin([{ session_id: "biz" }, { session_id: "flex" }], "tap"), true);
  assert.equal(b.calls[0].body.fresh, true);
  assert.equal(b.calls[0].body.device, "dev");
  assert.equal(L.waiting(), 2);
  assert.equal(L.rid(), "r1");
  L.onEvent({ session_id: "biz", status: "ready", opening: "DeskBot here. Q?", n: 1, loop: "L-3" });
  assert.equal(L.agents().biz.status, "ready");
  assert.equal(L.waiting(), 1);
  t += (READY_S + 1) * 1000; // flex never answered: past the bridge's wait it holds nothing
  assert.equal(L.waiting(), 0);
  L.landed("biz", 1, "round-r1-biz-1");
  assert.equal(L.agents().biz.status, "used");
  // A sync that still says ready (the landed post on its way) keeps it used here.
  b.set({ agents: [{ session_id: "biz", status: "ready", opening: "DeskBot here. Q?", n: 1 }] });
  await L.sync(true);
  assert.equal(L.agents().biz.status, "used");
  // Its next opening for a later pass: ready again.
  b.set({ agents: [{ session_id: "biz", status: "ready", opening: "DeskBot again.", n: 2 }] });
  await L.sync(true);
  assert.equal(L.agents().biz.status, "ready");
  L.answered("biz", 1);
  L.end("off");
  const paths = b.calls.map((c) => c.path);
  assert.deepEqual(paths.filter((p) => p !== "api/round"), ["api/round/start", "api/round/landed", "api/round/answered", "api/round/end"]);
  const evs = logs.map((x) => x[0]);
  for (const e of ["round-live-begin", "round-live-started", "round-live-agent", "round-live-landed", "round-live-answered", "round-live-end"]) assert.ok(evs.includes(e), e);
  assert.ok(!JSON.stringify(logs).includes("DeskBot here")); // ids and statuses, never words
});

test("createLiveRound: a bridge that cannot start the round (404, restarting) leaves it waiting and tries again, never canned", async () => {
  // Until then a
  // 404 switched this round to the canned one (the stored Question lines read by the app).
  let t = NOW;
  const logs = [];
  let status = 404;
  const calls = [];
  const fetcher = async (path, opts = {}) => {
    calls.push(path);
    if (status !== 200) return { ok: false, status };
    return { ok: true, status: 200, json: async () => ({ ok: true, on: true, round: { id: "r9" }, agents: [{ session_id: "biz", status: "asked", asked_s: 0 }], asked: ["biz"] }) };
  };
  const L = createLiveRound({ fetcher, clog: (ev) => logs.push(ev), now: () => t });
  assert.equal(await L.begin([{ session_id: "biz" }], "tap"), true);
  assert.equal(L.unsupported, undefined); // no canned fallback left to switch to
  assert.equal(L.active(), true);
  assert.ok(L.waiting() > 0); // the calm waiting state (thinking sound), never "complete"
  assert.ok(logs.includes("round-live-unsupported"));
  assert.equal(await L.retry([{ session_id: "biz" }]), false); // too soon
  t += RETRY_MS + 1;
  status = 503; // the bridge restarting
  assert.equal(await L.retry([{ session_id: "biz" }]), true);
  assert.ok(logs.includes("round-live-start-failed"));
  assert.ok(L.waiting() > 0);
  t += RETRY_MS + 1;
  status = 200; // back: the round starts, nothing read from the stored lines meanwhile
  assert.equal(await L.retry([{ session_id: "biz" }]), true);
  assert.equal(L.state.on, true);
  assert.equal(L.rid(), "r9");
  assert.equal(calls.filter((p) => p === "api/round/start").length, 3);
  L.end("off");
  assert.equal(L.waiting(), 0);
  assert.equal(await L.retry([{ session_id: "biz" }]), false); // off: never started again
});

test("the stored Question line is never a stop: no live view (bridge down), the round off, a reload", async () => {
  let live = null;
  let round = true;
  const feed = createLoopFeed({
    on: () => true, round: () => round, now: () => NOW,
    fetcher: async () => ({ ok: true, json: async () => ({ items: items() }) }),
    live: () => live,
  });
  await feed.tick(true);
  assert.deepEqual(feed.merge([], { activeId: "x", canGo: () => true }), []); // until Dec 9, 7:05 PM: "Matte or gloss?" and others
  live = { agents: {}, here: "" }; // the round on, nobody ready yet
  assert.deepEqual(feed.merge([], { activeId: "x", canGo: () => true }), []);
  live = { agents: { flex: { status: "asked" }, biz: { status: "nothing" } }, here: "" };
  assert.deepEqual(feed.merge([], { activeId: "x", canGo: () => true }), []); // an agent with no ready opening is not a stop
  round = false; // the next-agent button with the round off (always)
  live = null;
  assert.deepEqual(feed.merge([], { activeId: "x", canGo: () => true, always: true }), []);
  assert.ok(feed.count({ activeId: "x" }).length > 0); // the bolt's number off still counts the agents with loops
  // Every stop the feed gives carries the agent's own opening, never a stored line.
  round = true;
  live = { agents: { biz: { status: "ready", opening: "DeskBot here. Q?", n: 1 } }, here: "" };
  const q = feed.merge([], { activeId: "x", canGo: () => true });
  assert.deepEqual(q.map((c) => [c.text, c.loop.live]), [["DeskBot here. Q?", true]]);
  for (const stored of ["Matte or gloss?", "Budget?", "Ship it?"]) assert.ok(!JSON.stringify(q).includes(stored), stored);
});

test("Dec 9, 6:53 PM reproduced: twelve openings ready, each agent's own prepare reply held its place, none presented", async () => {
  // His first live round: every agent wrote "[quiet]" and its opening as a reply; the page made those
  // replies (and the fleet's verdict on DemoBot's) the agents' stops, and the loop feed left each ready
  // opening out as "in-round" (one stop per agent). He got reply, verdict and list stops instead.
  const loops = [
    { ref: "DemoBot@redmac/L-58", id: "L-58", agent: "DemoBot", machine: "redmac", sid: "demo", line: "Stored: redesign?", sig: "a" },
    { ref: "COMETS@bluemac/L-8", id: "L-8", agent: "COMETS", machine: "bluemac", sid: "bron", line: "Stored: ship?", sig: "b" },
    { ref: "Flex@goldmac/L-9", id: "L-9", agent: "ZestStuff", machine: "goldmac", sid: "flex", line: "Stored: page?", sig: "c" },
  ];
  const opening = { demo: "DemoBot here. You wanted to redesign the DemoBot app together. Want to start that talk now, or pick a time for it?", bron: "COMETS here. Ship the fix?", flex: "ZestStuff here. Publish the page?" };
  const agents = Object.fromEntries(Object.entries(opening).map(([sid, o]) => [sid, { status: "ready", opening: o, n: 1, round: "8d8ed3ef" }]));
  const logs = [];
  const feed = createLoopFeed({ on: () => true, round: () => true, now: () => NOW, clog: (ev, f) => logs.push([ev, f]), fetcher: async () => ({ ok: true, json: async () => ({ items: loops }) }), live: () => ({ agents, here: "" }) });
  await feed.tick(true);
  const queue = [
    { sid: "other", kind: "answer", key: "answer:other:1", needs: true, text: "An owed answer to his send." },
    { sid: "demo", kind: "verdict", key: "verdict:demo:x", needs: true, at: NOW, text: "Start DemoBot app redesign talk now, or pick a time?" },
    { sid: "bron", kind: "answer", key: "answer:bron:2", needs: true, texts: ["Older news.", opening.bron], text: opening.bron },
    { sid: "flex", kind: "reply", key: "reply:flex:3", needs: true, texts: [opening.flex], text: opening.flex },
    { sid: "op", kind: "prompt", key: "prompt:op:1", needs: true, text: "" },
  ];
  const q = feed.merge(queue, { activeId: "x", canGo: () => true });
  // The prompt first (it cannot go on without him), then the three openings, then the other agent's answer.
  assert.deepEqual(q.map((c) => c.kind), ["prompt", "loop", "loop", "loop", "answer"]);
  assert.deepEqual([q[0].sid, q[4].sid], ["op", "other"]);
  assert.deepEqual(q.filter((c) => c.kind === "loop").map((c) => c.text).sort(), [opening.demo, opening.bron, opening.flex].sort());
  assert.ok(q.every((c) => c.kind !== "loop" || c.loop.live));
  const items = logs.filter(([ev]) => ev === "loop-items").pop()[1];
  assert.equal(items.excluded?.["in-round"], undefined); // until Dec 9: "in-round": 3, offered 0
  assert.ok(logs.some(([ev, f]) => ev === "round-live-first" && f.n === 3));
});

test("liveOwn: a ready agent's other reasons give way; a used one's prepare reply and verdict never come back", () => {
  const a = { status: "used", opening: "DemoBot here. Talk now, or pick a time?", usedAt: NOW };
  const prep = { sid: "demo", kind: "reply", texts: ["[quiet]", "DemoBot here. Talk now, or pick a time?"] };
  assert.equal(ownPrepare(prep, a), true);
  assert.equal(ownPrepare({ sid: "demo", kind: "verdict", at: NOW - 5000 }, a), true); // the fleet's verdict on the prepare turn
  assert.equal(ownPrepare({ sid: "demo", kind: "verdict", at: NOW + 60000 }, a), false); // a newer need after their talk
  assert.equal(ownPrepare({ sid: "demo", kind: "reply", texts: ["Done: drafts now come as copyable blocks."] }, a), false);
  const queue = [prep, { sid: "demo", kind: "prompt" }, { sid: "biz", kind: "ask", text: "Booth?" }, { sid: "biz", kind: "block" }, { sid: "zed", kind: "reply", text: "Hi?" }];
  const out = liveOwn(queue, new Set(["biz"]), { demo: a });
  // Since Dec 9, late evening a hard block gives way to the agent's ready opening too (it has no words
  // of its own in a round since 9:45 PM; the opening is ranked first instead, roundasks_1209); a
  // terminal prompt stays.
  assert.deepEqual(out.queue.map((c) => [c.sid, c.kind]), [["demo", "prompt"], ["zed", "reply"]]);
  assert.deepEqual(out.dropped, [{ sid: "demo", kind: "reply" }, { sid: "biz", kind: "ask" }, { sid: "biz", kind: "block" }]);
});

test("withLoops: a live opening right after a prompt or block, before other replies; stored order otherwise kept", () => {
  const live = { sid: "b", kind: "loop", loop: { live: true } };
  const q = [{ sid: "p", kind: "prompt" }, { sid: "r", kind: "reply" }, { sid: "n", kind: "unseen", needs: false }];
  assert.deepEqual(withLoops(q, [live]).map((c) => c.sid), ["p", "b", "r", "n"]);
});

test("createLiveRound: askOne asks one agent again at once (the round for one agent)", async () => {
  const b = fakeBridge();
  const logs = [];
  const L = createLiveRound({ fetcher: b.fetcher, clog: (ev) => logs.push(ev), now: () => NOW });
  assert.equal(await L.askOne({ session_id: "biz", loops: [{ id: "L-3" }] }, "one-second-tap"), true);
  assert.deepEqual(b.calls[0].body, { stops: [{ session_id: "biz", loops: [{ id: "L-3" }] }], fresh: false, again: true, device: "", why: "one-second-tap" });
  assert.ok(logs.includes("round-live-one"));
  assert.equal(L.wants(), true);
});

test("a bridge restart mid-round: the page keeps its agents through the gap and takes the round up again", async () => {
  let t = NOW;
  let down = false;
  const b = fakeBridge();
  b.set({ agents: [{ session_id: "demo", status: "ready", opening: "DemoBot here. Q?", n: 1 }] });
  const fetcher = async (p, o) => {
    if (down) throw new TypeError("Load failed");
    return b.fetcher(p, o);
  };
  const L = createLiveRound({ fetcher, now: () => t });
  await L.begin([{ session_id: "demo" }], "tap");
  assert.equal(L.agents().demo.status, "ready");
  down = true; // the restart
  t += 20000;
  await L.sync(true);
  assert.equal(L.agents().demo.status, "ready"); // nothing lost, still presentable
  assert.equal(L.state.on, true);
  down = false;
  t += 20000;
  await L.sync(true);
  assert.equal(L.agents().demo.opening, "DemoBot here. Q?");
  // A reload of the page (a new state): the first read takes the bridge's round as it is.
  const L2 = createLiveRound({ fetcher, now: () => t });
  await L2.sync(true);
  assert.equal(L2.state.on, true);
  assert.equal(L2.agents().demo.status, "ready");
});

test("createLiveRound: more() posts only new agents, at most every MORE_MS; the start hold ends", async () => {
  let t = NOW;
  const b = fakeBridge();
  const L = createLiveRound({ fetcher: b.fetcher, now: () => t });
  await L.begin([{ session_id: "biz" }], "tap");
  await L.more([{ session_id: "biz" }, { session_id: "new" }]);
  assert.equal(b.calls.length, 1); // too soon
  t += 16000;
  await L.more([{ session_id: "biz" }, { session_id: "new" }]);
  assert.deepEqual(b.calls[1].body, { stops: [{ session_id: "new" }], fresh: false, device: "", why: "more" });
  L.hold();
  assert.equal(L.starting(), true);
  t += START_HOLD_MS + 1;
  assert.equal(L.starting(), false);
});

test("the feed: with the live round its stops are the ready openings, no batch, and his answer quotes the opening", async () => {
  const logs = [];
  let live = { agents: { biz: { status: "ready", opening: "DeskBot here. Q?", n: 1, loop: "L-4", round: "r1" } }, here: "" };
  const told = [];
  const feed = createLoopFeed({
    on: () => true, round: () => true, clog: (ev, f) => logs.push([ev, f]), now: () => NOW,
    fetcher: async () => ({ ok: true, json: async () => ({ items: items() }) }),
    live: () => live, onLiveAnswer: (sid, a) => told.push([sid, a.n, a.id]),
  });
  await feed.tick(true);
  const q = feed.merge([], { activeId: "x", canGo: () => true });
  assert.deepEqual(q.map((c) => [c.sid, c.text]), [["biz", "DeskBot here. Q?"]]); // flex still preparing: not a stop
  // The bolt counts every open loop, ready or preparing (Dec 9, about 8:10 PM: "Now it should always
  // show the number of open loops."); until then only the ready opening (1). Gone: no session.
  // Dec 10: the context-held loop is off the number (it was counted from Dec 9, 8:10 PM).
  assert.deepEqual(feed.count({ activeId: "x" }).map((c) => [c.sid, c.n]), [["biz", 2], ["flex", 1], ["op", 1]]);
  const visit = { sid: "biz" };
  assert.ok(feed.arrived(q[0], visit));
  const sent = feed.answer("biz", "Ten thousand.", visit, { name: "Casey" });
  assert.equal(sent, 'Ten thousand.\n(App note: Casey is answering the opening you gave for Lightning round (L-4): "DeskBot here. Q?". He moves on to the next agent as soon as he has sent this, so keep your reply short: it waits in this chat. Then, in this same turn, call round_ready with your next opening (anything more you need from him on this, or the most important other loop that still needs him), or round_ready(nothing=true) if nothing does; he gets it on a later pass. If he asked you something, your answer and the question still open are one piece: put the answer in that next opening, a sentence or two, then only the open question in a few words (for example \"Still open: now, or wait?\"), write no separate reply to it, and never say your last opening again.)');
  assert.deepEqual(told, [["biz", 1, "L-4"]]);
  assert.equal(feed.answer("biz", "And soon.", visit, { name: "Casey" }), "And soon."); // the agent has the context now
  assert.deepEqual(feed.state.pending, {}); // nothing recorded in the stored loop
  // The agent he is at a live stop with: its next opening waits for a later pass.
  live = { agents: { biz: { status: "ready", opening: "DeskBot again.", n: 2 } }, here: "biz" };
  assert.deepEqual(feed.merge([], { activeId: "biz", canGo: () => true, current: visit }), []);
  // No live view (until Dec 9, 7:05 PM the canned round: the stored question lines): no loop stop at all.
  live = null;
  assert.deepEqual(feed.merge([], { activeId: "x", canGo: () => true }), []);
});

const base = { on: true, visible: true, here: true, now: NOW, settled: true, queue: [{ sid: "next" }] };

test("decide: at a live stop his send moves him to the next ready opening at once (Dec 9, 7:50 PM)", () => {
  // Until 7:50 PM he stayed while the agent answered (live-talk);
  const visit = { sid: "biz", by: "rapid", answeredAt: NOW - 500, loop: { live: true } };
  assert.deepEqual(decide({ ...base, visit, committed: true, liveStop: true, liveDone: false }), { act: "move", to: "next" });
  assert.deepEqual(decide({ ...base, visit: { ...visit, answeredAt: 0 }, liveStop: true, liveDone: false }), { act: "stay", why: "waiting-answer" });
  assert.deepEqual(decide({ ...base, visit, liveStop: true, liveDone: false, talking: true }), { act: "stay", why: "talking" });
  // A reply he stayed to hear (nobody else was ready) plays to its end, then on with no settle wait.
  assert.deepEqual(decide({ ...base, visit, liveStop: true, liveDone: true, playing: { kind: "reply" } }), { act: "stay", why: "playing" });
  assert.deepEqual(decide({ ...base, visit, liveStop: true, liveDone: false, settled: false }), { act: "move", to: "next" });
  assert.deepEqual(decide({ ...base, visit, committed: true }), { act: "move", to: "next" });
});

test("roundComplete: never while agents prepare or at a live stop still talking", () => {
  const f = { on: true, visible: true, here: true, queue: [], committed: true, visit: { answeredAt: NOW } };
  assert.equal(roundComplete(f, true), true);
  assert.equal(roundComplete({ ...f, preparing: 2 }, true), false);
  assert.equal(roundComplete({ ...f, liveStop: true, liveDone: false }, true), false);
  assert.equal(roundComplete({ ...f, liveStop: true, liveDone: true }, true), true);
});

test("app.js wiring: the live round is the only round; no canned switch, no stored line at any arrival", () => {
  // The rollback setting and the 404 fallback are gone.
  const app = src("app.js");
  assert.equal(LR.CANNED_SETTING, undefined);
  assert.ok(!/prefs\.get\("roundCanned"|roundCanned\(\)|rapidRefreshAsk\(|liveRound\.unsupported/.test(app));
  assert.ok(!/roundCanned/.test(src("settings.js")));
  assert.match(app, /const liveRoundOn = \(\) => Boolean\(state\.rapid\?\.round\);/);
  assert.match(app, /if \(on && why !== "init" && why !== "synced" && why !== "resume"\) void rapidLiveBegin\(why\);/); // a resume from One asks nobody (Dec 16)
  assert.match(app, /if \(liveRound\.wants\(\)\) return void liveRound\.retry\(liveStopsNow\(\), "retry"\);/);
  // A loop stop without a live opening is refused at both arrival paths and in the round for one agent.
  assert.equal((app.match(/storedLineRefused\(sid, c, "(planned|receipt)"\)/g) || []).length, 2);
  assert.match(app, /if \(c\.type === "loop"\) return void storedLineRefused\(sid, \{ loop: c\.item, key: c\.item\?\.ref \}, "agent-round"\)/);
  assert.ok(!/loopQuestion\(sid, c\.item, line, "agent"\)/.test(app)); // the round for one agent read stored lines until Dec 9, 7:05 PM
  assert.match(app, /return liveItems\(mine, a \? \{ \[sid\]: a \} : \{\}, \{ rid: a\?\.round \|\| "" \}\)/);
  assert.match(app, /if \(!n\) agentRoundAsk\(sid,/);
  // No list item is a round stop at all since Dec 9, 7:55 PM (until then a list stop waited for its
  // agent's ready opening, and a list item made from a fleet loop was left out): roundlist_1209.test.mjs.
  assert.ok(!/liveOpeningReady\(|listItemStored\(|startListStop\(/.test(app));
  assert.match(app, /if \(!on && why !== "init" && why !== "side-step"\) liveRound\.end\(why\);/); // a side step to One pauses the round (Dec 16)
  assert.match(app, /case "round_ready":[^\n]*\n\s*liveRound\.onEvent\(ev\);/);
  assert.match(app, /live: liveFeedView, onLiveAnswer:/);
  assert.equal((app.match(/if \(c\.loop\?\.live\)[^\n]*sayRoundOpening\(/g) || []).length, 2); // both arrival paths
  assert.match(app, /liveStop: Boolean\(v && v\.sid === sid && v\.loop\?\.live\)/);
  // Dec 10 (roundsend_1210.test.mjs): his answers still on their way keep the round open too.
  assert.match(app, /preparing: \(liveRoundOn\(\) \? liveRound\.waiting\(\) : 0\) \+ roundSends\.unsettled\(\)/);
  assert.equal((app.match(/liveTurnEnded\(state\.activeId, ev\)/g) || []).length, 2); // both turn_end handlers
  assert.match(app, /if \(m\.round_opening\) markRoundOpening\(el\)/);
  assert.match(app, /liveWaitTick\(q, f\);/);
  assert.ok(!src("index.html").includes("roundCanned"));
});

test("the where line keeps the Macs sentence (Dec 10, macplaces.py: which Macs are with him)", () => {
  const line = "Where he is now: at home. He can talk, look at and tap his phone and do computer work at a Mac; he cannot do hands-on work at the shop (hardware, the shop Macs). Macs with him: bluemac and graymac. Not with him: redmac, goldmac and greenmac (at the shop); silvermac (somewhere else); studiomac (where unknown).";
  assert.ok(line.length > 300);
  const t = LR.whereText(line);
  assert.ok(t.startsWith(line) && t.endsWith(LR.WHERE_ASK));
  assert.ok(LR.whereText("Where he is now: " + "x".repeat(700)).length < 600 + LR.WHERE_ASK.length + 2);  // clipped
});
