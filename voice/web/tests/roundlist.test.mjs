// His lists in Lightning round (Dec 9, 2026, 7:55 PM: "the canned questions are terrible"): no list item
// is a round stop; the agents that own list items are asked to prepare with them (liveround.js
// listStops), each item named by id, short title (a feed's title hook) and kind (its loop kind). The
// app.js paths that could present a list item. No extension present.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { listStops, mergeStops, stopsFor, listKindOf } from "../liveround.js";
import { ownerRow } from "../kindcounts.js";
import { feedItems } from "../listround.js";
import { registerExtension, reset } from "../extensions.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const body = (fn) => app.slice(app.indexOf(fn), app.indexOf("\n}\n", app.indexOf(fn)));
const AT = new Date(2026, 11, 9, 19, 53, 0).getTime();
const ROWS = [
  { session_id: "plan0001", persona: "plannerbot", name: "PlannerBot", machine: "workmac" },
  { session_id: "demo0001", persona: "demobot", name: "DemoBot", machine: "studiomac" },
  { session_id: "op000001", persona: "operator", name: "OPERATOR", machine: "workmac" },
];
const DATA = {
  todos: {
    ok: true, agent: "plannerbot", machine: "workmac", sid: "plan0001",
    items: [
      { feed: "todos", id: "call-back", title: "Call the dentist back", line: "x", estimate_min: 3 },
      { feed: "todos", id: "later-one", title: "Later", line: "x", not_before: "2026-12-10T10:00:00-07:00" },
      { feed: "todos", id: "held", title: "Held", line: "x", ctx_held: true },
      { feed: "todos", id: "loop:demobot@studiomac/L-17", title: "Order the stencil", line: "stored line", loop: { ref: "demobot@studiomac/L-17", id: "L-17", agent: "demobot", machine: "studiomac", sid: "demo0001" } },
      { feed: "todos", id: "loop:operator@workmac/L-13", title: "Op", line: "stored line", loop: { ref: "operator@workmac/L-13", id: "L-13", agent: "operator", machine: "workmac", sid: "op000001" } },
    ],
  },
};
const stopsNow = (data = DATA, opts = {}) => listStops(data, {
  items: (f) => feedItems(f, { now: AT, skipHeld: true }),
  ownerOf: (feed, it, f) => ownerRow(it, f, { rows: ROWS }),
  skip: (it) => it.agent === "operator",
  now: AT,
  ...opts,
});

test("the list agents are asked to prepare with their items by id, short title and kind", () => {
  reset();
  const by = Object.fromEntries(stopsNow().map((x) => [x.session_id, x]));
  assert.deepEqual(Object.keys(by).sort(), ["demo0001", "plan0001"]); // the operator left out
  assert.deepEqual(by.plan0001.items, [{ id: "call-back", title: "Call the dentist back", kind: "to-do" }]); // held and not before its time: left out
  assert.deepEqual(by.demo0001.items, [{ id: "L-17", title: "Order the stencil", kind: "to-do" }]);
  assert.deepEqual(by.plan0001.loops, []);
  assert.equal(listStops({ todos: { ...DATA.todos, not_before: "2026-12-10T10:00:00-07:00" } }, { items: (f) => f.items, ownerOf: () => "plan0001", now: AT }).length, 0);
  assert.equal(listKindOf("todos"), "to-do");
});

test("a registered feed: its loop kind and its title hook name its items", () => {
  reset();
  registerExtension({ register: (api) => api.listFeed("errands", { loopKind: "errand", title: (it, clip) => clip(`${it.where} run`, 120) }) }, "demo");
  const data = { ...DATA, errands: { ok: true, agent: "demobot", machine: "studiomac", sid: "demo0001", items: [{ feed: "errands", id: "e1", where: "Post office", line: "x" }] } };
  const by = Object.fromEntries(stopsNow(data).map((x) => [x.session_id, x]));
  assert.deepEqual(by.demo0001.items, [{ id: "L-17", title: "Order the stencil", kind: "to-do" }, { id: "e1", title: "Post office run", kind: "errand" }]);
  reset();
});

test("one stop per agent: its loops and its list items together", () => {
  reset();
  const loopStops = stopsFor([{ ref: "plannerbot@workmac/L-58", id: "L-58", sid: "plan0001", agent: "plannerbot", machine: "workmac", title: "App redesign", line: "q", sig: "s" }], { now: AT });
  const m = mergeStops(loopStops, stopsNow());
  const p = m.find((x) => x.session_id === "plan0001");
  assert.deepEqual(p.loops, [{ id: "L-58", title: "App redesign" }]);
  assert.deepEqual(p.items.map((x) => x.id), ["call-back"]);
  assert.equal(m.length, 2);
});

test("app.js: no list stop is left at all", () => {
  for (const gone of ["weaveTick(", "weaveStart(", "startListStop(", "listStopAt(", "listRound().startOne(", "from \"./listweave.js\"", "from \"./listmix.js\""]) assert.ok(!app.includes(gone), gone);
  assert.match(body("function rapidSkipTarget("), /return rapidNextQueue\(\)\[0\] \|\| null; \/\/ never a list item/);
});

test("app.js: the list agents are asked; a coloured bolt or a Start row starts that agent's own round with the round on", () => {
  assert.match(body("function liveStopsNow("), /liveMergeStops\(liveStopsFor\(.*\), liveListStops\(\), liveAttnStops\(\)\)/);
  assert.match(body("function liveListStops("), /skip: only \? \(\) => false : rapidLoopSkipped/);
  assert.match(body("function rowKindStart("), /if \(state\.rapid\?\.round\) return void startAgentRound\(sid, "list"\);\n  void listRound\(\)\.start\(k\.feed, \{ who \}\);/);
  assert.match(app, /if \(rowListLive\(feed, "start"\)\) return; [^\n]*\n      void listRound\(\)\.start\(feed\);/);
  assert.match(body("function rowListLive("), /const kind = loopKindOf\(feed\);/);
  assert.match(body("function rapidSet("), /if \(on && listRound\.run\?\.running\?\.\(\)\) listRound\(\)\.stop\("lightning"\);/);
});

test("app.js: the list round waits for the extensions, and the open loops list names each section by its feed", () => {
  assert.match(app, /void loadExtensions\(\{ log: \(ev, f\) => clog\(ev, f\) \}\)/);
  assert.match(body("function listRound() {"), /ready: extensionsReady,/);
  assert.match(app, /const label = feedHooks\(feed\)\?\.section \|\| feed;/);
});
