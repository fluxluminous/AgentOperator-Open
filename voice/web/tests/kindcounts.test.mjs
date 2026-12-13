// The coloured bolts (kindcounts.js): one per list feed, counted on the row of the agent that holds
// the items. The product's to-dos (purple, the stylesheet's) and a registered feed (its own colour and
// place, extensions.js). Runs with no extension present.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { kinds, kindCounts, kindItems, ownerOf, ownedBy, sortCounts, kindOfFeed, feedOfKind } from "../kindcounts.js";
import { counts as listCounts } from "../listround.js";
import { createListRound } from "../listroundrun.js";
import { registerExtension, reset } from "../extensions.js";

const web = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const rows = [
  { session_id: "pl", persona: "plannerbot", machine: "workmac" },
  { session_id: "pl2", persona: "plannerbot", machine: "workmac" },
  { session_id: "dm", persona: "DemoBot", machine: "workmac" },
];
const loopItem = (agent, id, sid = "") => ({ feed: "todos", id: `loop:${agent}@workmac/${id}`, line: `${agent} ${id}.`, loop: { ref: `${agent}@workmac/${id}`, id, agent, machine: "workmac", sid } });
const DATA = {
  on: true,
  mode: "all",
  todos: { ok: true, agent: "plannerbot", machine: "workmac", items: [
    { feed: "todos", id: "t1", line: "Call the bank.", kind: "quick" },
    { feed: "todos", id: "t2", line: "Taxes.", kind: "project", ctx_held: true },
    { feed: "todos", id: "t3", line: "Later.", not_before: "2099-01-01T00:00:00Z" },
    loopItem("demobot", "L-17", "dm"),
    loopItem("ghost", "L-1", ""),
  ] },
};
const DEMO = { register: (api) => api.listFeed("errands", { tag: "errand", color: "#33aa66", order: -1 }) };

test("no extension: one kind, the to-dos, coloured by the stylesheet", () => {
  reset();
  assert.deepEqual(kinds(), [{ kind: "todo", feed: "todos", cls: "s-kind-todo", color: "" }]);
  assert.equal(kindOfFeed("todos"), "todo");
  assert.equal(feedOfKind("todo"), "todos");
  assert.equal(kindOfFeed("errands"), "");
});

test("counts on the row of the agent that holds them, as the list round's sections count", () => {
  reset();
  const c = kindCounts({ data: DATA, rows });
  assert.deepEqual(Object.fromEntries(c.todo), { pl: 2, dm: 1 }, "the file's own on its agent's first row (held still counts, not the not-yet one); DemoBot's loop");
  assert.deepEqual(c.unlisted, { todo: 1 }, "an agent with no row: nowhere");
  const sum = [...c.todo.values()].reduce((a, b) => a + b, 0);
  assert.equal(sum + c.unlisted.todo, listCounts(DATA, { mode: "all" }).todos);
  assert.equal(kindCounts({ data: DATA, rows, mode: "off" }).todo.size, 0);
  assert.equal(kindCounts({ data: null, rows }).todo.size, 0);
  const c2 = kindCounts({ data: DATA, rows, listed: rows.filter((r) => r.session_id !== "pl") });
  assert.deepEqual(Object.fromEntries(c2.todo), { pl2: 2, dm: 1 }, "a hidden session's items go to the first listed row of its agent");
});

test("the Open loops sort adds every kind to the yellow stops; owners", () => {
  reset();
  const c = kindCounts({ data: DATA, rows });
  assert.deepEqual(Object.fromEntries(sortCounts(new Map([["dm", 3]]), c)), { dm: 4, pl: 2 });
  assert.equal(ownerOf(DATA.todos.items[0], DATA.todos), "plannerbot@workmac");
  assert.equal(ownerOf(DATA.todos.items[3], DATA.todos), "demobot@workmac");
  assert.ok(ownedBy("PlannerBot@workmac")(DATA.todos.items[0], DATA.todos));
  assert.deepEqual(kindItems(DATA, "todos").map((x) => x.who), ["plannerbot@workmac", "plannerbot@workmac", "demobot@workmac", "ghost@workmac"]);
});

test("a registered feed: its own kind, colour and place left of the to-dos", () => {
  reset();
  registerExtension(DEMO, "demo");
  assert.deepEqual(kinds().map((k) => [k.kind, k.feed, k.cls, k.color]), [["errand", "errands", "s-kind-errand", "#33aa66"], ["todo", "todos", "s-kind-todo", ""]]);
  const data = { ...DATA, errands: { ok: true, agent: "DemoBot", machine: "workmac", items: [{ feed: "errands", id: "e1", line: "x" }] } };
  const c = kindCounts({ data, rows });
  assert.deepEqual(Object.fromEntries(c.errand), { dm: 1 });
  assert.deepEqual(Object.fromEntries(sortCounts(new Map(), c)), { dm: 2, pl: 2 });
  reset();
});

test("tap: the list round starts for that agent's items of that kind only", async () => {
  reset();
  const said = [];
  const r = createListRound({ fetcher: async () => ({ ok: true, json: async () => DATA }), say: (t) => (said.push(t), true), mode: () => "all" });
  await r.start("todos", { who: "demobot@workmac" });
  assert.equal(r.state.item.id, "loop:demobot@workmac/L-17");
  assert.deepEqual(said, ["demobot L-17."]);
  const r2 = createListRound({ fetcher: async () => ({ ok: true, json: async () => DATA }), say: () => true, mode: () => "all" });
  await r2.start("todos");
  assert.equal(r2.state.item.id, "t1");
  const app = web("app.js");
  assert.match(app, /x\.kind \? rowKindStart\(sid, x\.kind\) : rowLoopsStart\(sid\)/);
  assert.match(app, /void listRound\(\)\.start\(k\.feed, \{ who \}\)/);
  assert.match(app, /if \(x\.color\) b\.style\.color = x\.color;/, "a feed's own colour on its bolt");
});

test("the to-dos' colour is defined once and readable; the bolts share the yellow one's glyph and size", () => {
  const css = web("styles.css");
  assert.equal((css.match(/--bolt-todo:/g) || []).length, 1);
  assert.match(css, /\.s-kind-todo \{ color: var\(--bolt-todo\); \}/);
  assert.match(css, /\.s-loops, \.s-kind \{ height: 40px; min-width: 40px;/);
  // No agent name anywhere in the module.
  assert.doesNotMatch(web("kindcounts.js").replace(/^\/\/.*$/gm, ""), /bot\b/i);
});
