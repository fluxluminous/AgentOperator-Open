// The Clara stop (Dec 8, 1:55 PM, driving, in Lightning round). OKRbot's to-do "Reply to Clara, about
// 5 minutes. Do it now?" was woven in as a list stop. His 17-character answer (the log keeps only its
// length) was "unclear": nothing was posted, the same line was read again, and he left by a chip.
// Casey: [the owner's words, omitted]
// . Now words the to-do list
// cannot place end the stop and go on, tagged with the item, to the conversation he is in (since Dec 8
// the list's own agent, OKRbot); in the list round on its own they go to OKRbot as "said".
//   node --test web/tests/liststopanna_1208.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createListRound } from "../listroundrun.js";
import { todoAnswer } from "../listround.js";

const ANNA = { id: "clara-reply", title: "Reply to Clara", minutes: 5, kind: "quick", line: "Reply to Clara, about 5 minutes. Do it now?" };
const DATA = () => ({ on: true, mode: "all", todos: { ok: true, agent: "okrbot", items: [{ ...ANNA }] } });
const NOW = Date.parse("2026-12-08T13:55:00-07:00");

function harness() {
  const h = { said: [], logs: [], posts: [], done: [], store: {} };
  const fetcher = async (url, opts = {}) => {
    if (url === "api/listround") return { ok: true, json: async () => DATA() };
    h.posts.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ ok: true, sent: true }) };
  };
  h.r = createListRound({
    fetcher,
    say: (text, meta) => (h.said.push({ text, meta }), true),
    clog: (ev, f) => h.logs.push([ev, f]),
    now: () => NOW,
    setTimer: () => 0,
    clearTimer: () => {},
    prefs: { get: (k, d) => h.store[k] ?? d, set: (k, v) => (h.store[k] = v) },
    mode: () => "both",
  });
  h.one = (item) => h.r.startOne("todos", item, { onDone: (x) => h.done.push(x) });
  h.hear = () => h.said.splice(0).map((s) => (h.r.spoken(s.meta, true), s));
  h.tick = async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  };
  return h;
}

// Plausible 17-character answers to "Reply to Clara ... Do it now?" that the to-do words do not place.
const FREE = ["I already replied", "I texted her back", "Did that already.", "I'll do it later.", "Tell her I'm busy"];

test("at a list stop, words the to-do list cannot place go on to his conversation, tagged; the stop ends, nothing read again", async () => {
  for (const w of FREE) {
    assert.equal(todoAnswer(w), null, `fixture is not one of the fixed words: ${w}`);
    const h = harness();
    await h.one({ id: "clara-reply" });
    assert.ok(h.hear().length >= 1, "the line was read");
    assert.equal(h.r.utterance(w, { voice: true }), false, "not taken: his words go on");
    await h.tick();
    assert.equal(h.r.takePass(), `[todo clara-reply] said: ${w}`, w);
    assert.deepEqual(h.posts, [], "the list posts nothing itself");
    assert.deepEqual(h.hear(), [], `the same line is not read again: ${w}`);
    assert.deepEqual(h.done, [{ feed: "todos", id: "clara-reply", why: "said" }], `the round goes on: ${w}`);
    assert.equal(h.r.takes(), false);
  }
});

test("in the list round on its own, a to-do's unplaced words go to its agent as said, and it goes on", async () => {
  const h = harness();
  await h.r.start("todos");
  h.hear();
  h.r.utterance("I already replied", { voice: true });
  await h.tick();
  assert.deepEqual(h.posts.map((p) => [p.id, p.decision, p.arg]), [["clara-reply", "said", "I already replied"]]);
});

test("the fixed words are unchanged at a to-do stop", async () => {
  const h = harness();
  await h.one({ id: "clara-reply" });
  h.hear();
  h.r.utterance("already done", { voice: true });
  await h.tick();
  assert.deepEqual(h.posts.map((p) => p.decision), ["done"]);
  assert.deepEqual(h.done, [{ feed: "todos", id: "clara-reply", why: "answered" }]);
});
