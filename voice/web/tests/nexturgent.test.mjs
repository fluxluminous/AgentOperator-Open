// nexturgent.test.mjs: the button action "Next most urgent agent" (B-064). It walks the Lightning
// round's own order (rapidfire.js openItems and rotate, loopround.js withLoops), never its own.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { nextUrgent, walkedAdd, blockedNow, NEXT_URGENT, WALK_MS } from "../nexturgent.js";
import { openItems, rotate } from "../rapidfire.js";
import { loopEntries, withLoops } from "../loopround.js";
import { createLoopFeed } from "../loopfeed.js";
import { CATALOGUE, pickerGroups, okPress, action } from "../buttonactions.js";
import { normalizeMap } from "../buttonmap.js";

const here = dirname(fileURLToPath(import.meta.url));
const DEC6 = new Date(2026, 11, 6, 9).getTime(); // local Dec 6, 2026, 9 AM: "2026-12-06" is due today
const NOW = DEC6;
const loop = (agent, id, sid, extra = {}) => ({ ref: `${agent}@redmac/${id}`, id, agent, machine: "redmac", sid, line: `${agent} ${id} line.`, source: "title", due: "", since: "2026-12-01", sig: `s-${agent}-${id}`, ...extra });
const rec = (turn, atMs, text, declared) => ({ turn_id: turn, t0: atMs / 1000, texts: [text], sentences: 1, heard: 0, ended: true, declared });

/** The Lightning round's list for these facts, as app.js rapidQueue builds it (one function each). */
function lightning({ activeId = "", walkedRound = [] } = {}) {
  const q = openItems({
    activeId,
    now: NOW,
    rows: [
      { session_id: "prompt", state: "needs_attention", need_at: NOW / 1000 - 600, need: "Allow edit?" },
      { session_id: "ask" }, { session_id: "need" }, { session_id: "newsOld" }, { session_id: "newsNew" }, { session_id: "here" },
    ],
    attention: [{ sid: "ask", id: "a1", headline: "Which plan do you want?" }],
    receipts: {
      // News that came first, then a reply that needs him that came later: the fresh needs-you goes first.
      newsOld: [rec("t1", NOW - 3600_000, "Deployed the fix to production and checked the logs, all clean.", "news")],
      need: [rec("t2", NOW - 60_000, "Should I merge the branch now or wait for your review?", "needs")],
      newsNew: [rec("t3", NOW - 120_000, "The nightly report finished and the numbers look normal today.", "news")],
      here: [rec("t4", NOW - 30_000, "Can you look at this?", "needs")],
    },
  });
  const { entries } = loopEntries([loop("Zest", "L-1", "loopNoDue"), loop("Biz", "L-3", "loopDue", { due: "2026-12-06" })], { activeId, queue: q, now: NOW });
  return rotate(withLoops(q, entries), [], 0, walkedRound);
}

/** Press after press from `from`, as app.js buttonNextUrgent does (he lands on each one). */
function walk(from, n = 20) {
  let walked = [];
  let at = from;
  const went = [];
  for (let i = 0; i < n; i++) {
    const p = nextUrgent(lightning({ activeId: at }), walked, { activeId: at, now: NOW + i * 1000 });
    if (!p.to) break;
    went.push(p.to.sid);
    walked = walkedAdd(walked, p.to, NOW + i * 1000);
    at = p.to.sid;
  }
  return went;
}

test("its order is the Lightning round's order: prompts, asks, needs, due loops, news, undated loops", () => {
  const q = lightning({ activeId: "here" });
  assert.deepEqual(q.map((c) => c.sid), ["prompt", "ask", "need", "loopDue", "newsNew", "newsOld", "loopNoDue"]);
  // The first press goes to the head of that very list, whatever it is.
  const p = nextUrgent(q, [], { activeId: "here", now: NOW });
  assert.equal(p.to, q[0]);
  assert.equal(p.to.kind, "prompt");
  assert.equal(p.left, q.length - 1);
});

test("a fresh reply that needs him outranks older and newer news; a due loop comes before news", () => {
  const order = lightning({ activeId: "here" }).map((c) => c.sid);
  assert.ok(order.indexOf("need") < order.indexOf("newsOld"));
  assert.ok(order.indexOf("need") < order.indexOf("newsNew"));
  assert.ok(order.indexOf("loopDue") < order.indexOf("newsNew"));
  assert.ok(order.indexOf("loopNoDue") > order.indexOf("newsOld"));
});

test("the session on screen is never the target (also a follow-on loop of it)", () => {
  const q = [{ sid: "here", kind: "loop", follow: true, keys: ["loop:x"] }, { sid: "b", kind: "reply", keys: ["reply:b:1"] }];
  assert.equal(nextUrgent(q, [], { activeId: "here" }).to.sid, "b");
});

test("repeated presses walk forward through the whole list, then come round again (Dec 17)", () => {
  const went = walk("here", 10);
  // The session he started on needs him too: once he has left it, it takes its place in the order.
  assert.deepEqual(went.slice(0, 8), ["prompt", "ask", "need", "here", "loopDue", "newsNew", "newsOld", "loopNoDue"]);
  assert.equal(new Set(went.slice(0, 8)).size, 8, "every one once before any comes again");
  // A visit without an answer never removes it: the one walked longest ago is next
  assert.deepEqual(went.slice(8), ["prompt", "ask"]);
});

test("a visited one comes back only when something new arrived there, or after the walk window", () => {
  const q = [{ sid: "a", kind: "reply", rank: 2, keys: ["reply:a:1"] }, { sid: "b", kind: "unseen", rank: 3, keys: ["reply:b:1"] }];
  const walked = walkedAdd([], q[0], NOW);
  assert.equal(nextUrgent(q, walked, { activeId: "x", now: NOW + 1000 }).to.sid, "b");
  const newer = [{ ...q[0], keys: ["reply:a:1", "ask:9"] }, q[1]];
  assert.equal(nextUrgent(newer, walked, { activeId: "x", now: NOW + 1000 }).to.sid, "a", "something new there");
  assert.equal(nextUrgent(q, walked, { activeId: "x", now: NOW + WALK_MS + 1 }).to.sid, "a", "the walk forgot it");
  // Visiting marks nothing done: the list itself is untouched.
  assert.equal(q.length, 2);
});

test("nothing waiting anywhere: no target (the press's nothing sound), and when all were visited it says so", () => {
  const none = nextUrgent([], [], { activeId: "x" });
  assert.equal(none.to, null);
  assert.equal(none.passed, 0);
  const q = [{ sid: "a", keys: ["k"] }];
  const all = nextUrgent(q, walkedAdd([], q[0], NOW), { activeId: "x", now: NOW });
  assert.equal(all.to.sid, "a", "a visit without an answer never removes it: it comes round again (Dec 17)");
  assert.equal(all.cycled, true);
  assert.equal(all.passed, 1);
});

test("never over his words: held to talk or dictating, or a prompt holding his message", () => {
  assert.equal(blockedNow({ talking: true }), "talking");
  assert.equal(blockedNow({ promptHeld: true }), "prompt-holds-message");
  assert.equal(blockedNow({}), null);
});

test("with the round off a loop is never a stop for the button: no stored line (Dec 9, 7:05 PM)", async () => {
  // Until then the
  // button's next agent with the round off could be a loop stop that read its stored Question line.
  const fetcher = async () => ({ ok: true, json: async () => ({ on: true, items: [loop("Biz", "L-3", "b", { due: "2026-12-06" })] }) });
  const logs = [];
  const feed = createLoopFeed({ on: () => true, round: () => false, fetcher, now: () => NOW, clog: (e) => logs.push(e) });
  await feed.tick();
  const base = [{ sid: "x", needs: true }];
  assert.deepEqual(feed.merge(base), base, "the round's own queue while off: as before");
  assert.deepEqual(feed.merge(base, { always: true }), base);
  assert.ok(!logs.includes("loop-items") && !logs.includes("rapid-loops-batch"), "off: no batch started, nothing logged");
});

test("an action in the one catalogue: the Settings pickers, press counts, the map, and the bridge's choices (app_buttons)", () => {
  const a = action(NEXT_URGENT);
  assert.ok(a && a.press && a.hold && a.label === "Next most urgent agent" && a.locked === "no" && a.note.length > 20);
  for (const where of ["press", "hold"]) assert.ok(pickerGroups(where).find((g) => g.group === "Who to talk to").items.some((x) => x.id === NEXT_URGENT), where);
  assert.ok(okPress(NEXT_URGENT));
  const m = normalizeMap({ devices: { d: { name: "Ring", buttons: { b1: { press: NEXT_URGENT, hold: NEXT_URGENT, presses: { 2: NEXT_URGENT } } } } } });
  assert.deepEqual(m.devices.d.buttons.b1, { press: NEXT_URGENT, hold: NEXT_URGENT, presses: { 2: NEXT_URGENT } });
  // Default since 74eb4f8 (press map, Dec 17): a double press goes to the next agent; single press
  // and hold are never it by default, and a set double press is kept (normalizeMap above).
  assert.equal(CATALOGUE.defaults.presses["2"], NEXT_URGENT);
  const { presses, ...single } = CATALOGUE.defaults;
  assert.ok(!JSON.stringify(single).includes(NEXT_URGENT));
  // The bridge reads the same text (settings.py load_button_catalogue) for app_buttons and set_button_action.
  const js = readFileSync(join(here, "../buttonactions.js"), "utf8").match(/\/\/ catalogue:begin\nexport const CATALOGUE = ([\s\S]*?);\n\/\/ catalogue:end/);
  assert.ok(JSON.parse(js[1]).actions.some((x) => x.id === NEXT_URGENT && x.press && x.hold));
});
