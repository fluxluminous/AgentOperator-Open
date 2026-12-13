// The retired weave of his lists into Lightning round (listweave.js, listmix.js; H-047), kept pure and
// tested: the list round's filters, the rhythm (two questions, then one list item, the lists taking
// turns in their order), batches of three. The to-dos and a registered demo feed. No extension present.
import test from "node:test";
import assert from "node:assert/strict";
import { createWeave, weaveLists, importanceOf, SETTING } from "../listweave.js";
import { mix, feeds as weaveFeeds, skipAdd, skipPrune, listOrder, isQuick, importanceRank, QUICK_MIN } from "../listmix.js";
import { registerExtension, reset } from "../extensions.js";

const todo = (id, extra = {}) => ({ feed: "todos", id, line: `${id}, about 10 minutes. Do it now?`, title: id, kind: "quick", estimate_min: 10, ...extra });
const errand = (id, extra = {}) => ({ feed: "errands", id, line: `${id} is due.`, ...extra });
const DEMO = { register: (api) => api.listFeed("errands", { tag: "errand", order: -1 }) };
const NOW = Date.parse("2026-12-08T10:30:00-07:00");
const L = (e, t) => ({ errands: e.map((id) => ({ id })), todos: t.map((id) => ({ id })) });

test("no extension: one list, the to-dos; filters, quick and Important first, doing first", () => {
  reset();
  assert.deepEqual(weaveFeeds(), ["todos"]);
  const data = { todos: { ok: true, items: [todo("a", { estimate_min: 30 }), todo("b", { estimate_min: 3 }), todo("held", { ctx_held: true }), todo("later", { not_before: "2026-12-08T18:00:00-07:00" }), { ...todo("loop:x"), priority: "P1", estimate_min: 30, loop: { ref: "x" } }] } };
  const l = weaveLists(data, { now: NOW, done: new Set(["todos:a"]) });
  assert.deepEqual(Object.keys(l), ["todos"]);
  assert.deepEqual(l.todos.map((x) => x.id), ["b", "loop:x"]);
  const d = weaveLists({ todos: { ok: true, items: [todo("water"), todo("shop")] } }, { now: NOW, doing: { id: "shop" } });
  assert.deepEqual(d.todos.map((x) => [x.id, Boolean(x.doing)]), [["shop", true], ["water", false]]);
  assert.deepEqual([importanceOf("1"), importanceOf("P2"), importanceOf("3"), importanceOf("High"), importanceOf("low"), importanceOf("")], ["high", "normal", "low", "high", "low", ""]);
  assert.equal(SETTING, "roundListWeave");
});

test("a registered feed takes its turn first (its order); a feed not yet open is never offered unprompted", () => {
  reset();
  registerExtension(DEMO, "demo");
  assert.deepEqual(weaveFeeds(), ["errands", "todos"]);
  const data = { todos: { ok: true, items: [todo("t1")] }, errands: { ok: true, items: [errand("e1")], not_before: "2026-12-08T12:00:00-07:00" } };
  assert.deepEqual(weaveLists(data, { now: NOW }).errands, []);
  assert.deepEqual(weaveLists(data, { now: Date.parse("2026-12-08T13:00:00-07:00") }).errands.map((x) => x.id), ["e1"]);
  assert.deepEqual(weaveLists(data, { now: NOW, mode: "errands" }).todos, [], "the setting decides which lists");
  assert.deepEqual(weaveLists({ errands: { ok: true, items: [errand("e1"), errand("e2")] } }, { now: NOW, skips: { errands: { e1: 1 } } }).errands.map((x) => x.id), ["e2", "e1"]);
  reset();
});

test("pass: two questions, then one list item, taking turns; batches of three once the questions are done", () => {
  reset();
  registerExtension(DEMO, "demo");
  const w = createWeave();
  const lists = L(["e1", "e2"], ["t1", "t2"]);
  assert.equal(w.due(lists, { questions: 5 }), null);
  w.question();
  w.question();
  const c = w.due(lists, { questions: 3 });
  assert.deepEqual([c.feed, c.item.id, c.batch], ["errands", "e1", false]);
  w.started(c);
  assert.equal(w.due(lists, { questions: 3 }), null, "never two list stops at once");
  w.finished(c, "answered");
  w.question();
  w.question();
  assert.equal(w.due(L(["e2"], ["t1", "t2"]), { questions: 1 }).feed, "todos", "the other list next");
  const v = createWeave();
  let left = L(["e1", "e2", "e3"], ["t1", "t2"]);
  const seen = [];
  let ended = false;
  for (let i = 0; i < 4; i++) {
    const s = v.due(left, { questions: 0 });
    if (!s) break;
    v.started(s);
    seen.push(s.item.id);
    ended = v.finished(s, "answered").batchEnded;
    left = { errands: left.errands.filter((x) => x.id !== s.item.id), todos: left.todos.filter((x) => x.id !== s.item.id) };
  }
  assert.deepEqual(seen, ["e1", "t1", "e2"]);
  assert.equal(ended, true);
  assert.equal(v.left(left), 2);
  reset();
});

test("order in a list: quick first, then Important, then due date, then the list's own order", () => {
  assert.equal(QUICK_MIN, 5);
  const items = [
    { id: "a" },
    { id: "b", estimate_min: 30, important: "high" },
    { id: "c", estimate_min: 5 },
    { id: "d", important: "low" },
    { id: "e", due: "2026-12-09" },
    { id: "f", due: "2026-12-08", important: "normal" },
    { id: "g", estimate_min: 2, important: "high" },
    { id: "h", loop: { important: "high" } },
  ];
  assert.deepEqual(listOrder(items).map((x) => x.id), ["g", "c", "b", "h", "f", "e", "a", "d"]);
  assert.ok(isQuick({ estimate_min: 5 }) && !isQuick({ estimate_min: 6 }) && !isQuick({}));
  assert.equal(importanceRank({ important: "nonsense" }), 1);
  assert.deepEqual(listOrder(items, { quickMin: 1 }).map((x) => x.id).slice(0, 3), ["b", "g", "h"]);
});

test("no extension: the rhythm with one list, every third stop, a batch of three after the questions", () => {
  reset();
  const stops = mix([{ key: "q1" }, { key: "q2" }, { key: "q3" }, { key: "q4" }], { todos: [{ id: "t1" }, { id: "t2" }, { id: "t3" }, { id: "t4" }, { id: "t5" }] });
  assert.deepEqual(stops.map((s) => (s.kind === "question" ? s.c.key : `${s.item.id}${s.batch ? "*" : ""}`)).join(" "), "q1 q2 t1 q3 q4 t2 t3* t4* t5*");
  assert.deepEqual(mix([], {}), []);
});

test("mix and the skip record follow the registered lists", () => {
  reset();
  registerExtension(DEMO, "demo");
  const stops = mix([{ key: "q1" }, { key: "q2" }, { key: "q3" }, { key: "q4" }], L(["e1"], ["t1", "t2"]));
  assert.deepEqual(stops.map((s) => (s.kind === "question" ? s.c.key : `${s.feed}:${s.item.id}`)), ["q1", "q2", "errands:e1", "q3", "q4", "todos:t1", "todos:t2"]);
  const st = skipAdd({}, "errands", "e1", NOW);
  assert.deepEqual(st, { errands: { e1: NOW } });
  assert.deepEqual(skipAdd({}, "unknown", "x", NOW), {});
  assert.deepEqual(skipPrune(st, L(["e1"], []), NOW + 1000), st);
  reset();
});
