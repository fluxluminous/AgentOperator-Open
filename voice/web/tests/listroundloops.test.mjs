// Every other agent's loop of a list kind in the list round (Dec 7, 2026): `Kind: to-do` loops in the
// to-dos section. Casey: [the owner's words, omitted] The
// bridge puts each such loop in its section (listround.py loop items, id "loop:<ref>", loop {ref, sig,
// id, agent, machine, sid}); here: the section's rows and count, the round reading it like the
// others, and his answer going to that agent as "[loop L-n] ..." (never the to-do agent's fixed answers).
import test from "node:test";
import assert from "node:assert/strict";
import { loopAnswer, loopText, answerBody, counts, feedItems } from "../listround.js";
import { createListRound } from "../listroundrun.js";
import { feedRows } from "../loopslist.js";
import { NOTE_PREFIX } from "../loopround.js";

const todo = (id, extra = {}) => ({ feed: "todos", id, line: `${id}, about 10 minutes. Do it now?`, title: id, kind: "quick", estimate_min: 10, ...extra });
const loopItem = (agent, lid, line, extra = {}) => ({
  feed: "todos", id: `loop:${agent}@workmac/${lid}`, line, title: `${lid} title`, estimate_min: null, not_before: "", due: "2026-12-08", since: "2026-12-01", priority: "", kind: "quick",
  loop: { ref: `${agent}@workmac/${lid}`, sig: `sig-${lid}`, id: lid, agent, machine: "workmac", sid: `${agent}-sid`, confirmed: "" },
  ...extra,
});
const P17 = () => loopItem("plannerbot", "L-17", "Could you print the latest back cover?");
const DATA = () => ({ on: true, mode: "all", feeds: ["todos"], todos: { ok: true, loops: 1, items: [todo("water"), P17()] } });

function harness(data) {
  const h = { said: [], logs: [], posts: [], data, store: {} };
  h.r = createListRound({
    fetcher: async (url, opts = {}) => {
      if (url === "api/listround") return { ok: true, json: async () => JSON.parse(JSON.stringify(h.data)) };
      h.posts.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ ok: true, sent: true }) };
    },
    say: (text, meta) => (h.said.push({ text, meta }), true),
    clog: (ev, f) => h.logs.push([ev, f]),
    now: () => Date.parse("2026-12-07T19:00:00-07:00"),
    setTimer: () => 0,
    clearTimer: () => {},
    prefs: { get: (k, d) => h.store[k] ?? d, set: (k, v) => (h.store[k] = v) },
    mode: () => "all",
    name: () => "Jordan",
  });
  h.hear = () => {
    const all = h.said.splice(0);
    for (const s of all) h.r.spoken(s.meta, true);
    return all.map((s) => s.text);
  };
  h.tick = () => new Promise((r) => setTimeout(r, 0));
  return h;
}

test("a loop item: the round's own words, else his words as they are", () => {
  assert.deepEqual(loopAnswer("skip"), { decision: "skip" });
  assert.deepEqual(loopAnswer("Stop."), { decision: "stop" });
  assert.deepEqual(loopAnswer("repeat that"), { decision: "repeat" });
  assert.deepEqual(loopAnswer("Done, the vents fit. "), { decision: "answer", arg: "Done, the vents fit." });
  assert.deepEqual(loopAnswer("do it"), { decision: "answer", arg: "do it" }); // the agent reads it
  assert.equal(loopAnswer("  "), null);
});

test("his answer as it goes: tagged once, with the agent-only note of the question asked", () => {
  const t = loopText(P17(), "done", "Jordan");
  assert.ok(t.startsWith("[loop L-17] done\n" + NOTE_PREFIX));
  assert.ok(t.includes("Could you print the latest back cover?"));
  assert.deepEqual(answerBody("todos", P17(), { decision: "answer", arg: "done" }, { name: "Jordan" }), { feed: "todos", id: "loop:plannerbot@workmac/L-17", decision: "answer", arg: "done", heard: "", text: t });
  assert.equal("text" in answerBody("todos", P17(), { decision: "more" }), false);
});

test("the section: rows carry the agent's name, the count includes them, the file's own stay unnamed", () => {
  const d = DATA();
  assert.deepEqual(counts(d, { mode: "all" }), { todos: 2 });
  const rows = feedRows("todos", feedItems(d.todos));
  assert.equal(rows[0].fromLoop, undefined);
  assert.deepEqual([rows[1].agent, rows[1].fromLoop, rows[1].line, rows[1].due, rows[1].since], ["plannerbot", true, "L-17 title", "2026-12-08", "2026-12-01"]);
});

test("runner: a to-do loop is read after the file's own and his answer goes to its agent tagged", async () => {
  const h = harness(DATA());
  await h.r.start("todos");
  assert.deepEqual(h.hear(), ["water, about 10 minutes. Do it now?"]);
  h.r.utterance("done");
  await h.tick();
  await h.tick();
  assert.deepEqual(h.posts[0], { feed: "todos", id: "water", decision: "done", arg: "", heard: "" });
  assert.deepEqual(h.hear(), ["Could you print the latest back cover?"]);
  h.r.utterance("I printed it, the side vents are too tight");
  await h.tick();
  const p = h.posts[1];
  assert.equal(p.id, "loop:plannerbot@workmac/L-17");
  assert.equal(p.decision, "answer");
  assert.ok(p.text.startsWith("[loop L-17] I printed it, the side vents are too tight\n"));
  assert.ok(!JSON.stringify(h.logs).includes("side vents")); // ids and decisions only
});

test("runner: skip and repeat on a loop item are the round's, nothing is sent", async () => {
  const h = harness({ ...DATA(), todos: { ok: true, items: [P17()] } });
  await h.r.start("todos");
  h.hear();
  h.r.utterance("repeat");
  assert.deepEqual(h.hear(), ["Could you print the latest back cover?"]);
  h.r.utterance("skip");
  await h.tick();
  assert.equal(h.posts.length, 0);
});
