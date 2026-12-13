// Quick to-dos and the to-do purge, page side (L-252, Dec 12, 2026). Casey's words, relayed by the to-do
// agent: [the owner's words, omitted]
// His answer at a live stop now carries his words to the bridge
// (api/round/answered text), so a to-do he answered keeps its return rule and the agents that track the
// loop get his words; nothing else about the post changes.
import test from "node:test";
import assert from "node:assert/strict";
import { createLiveRound } from "../liveround.js";

function harness() {
  const posts = [];
  const fetcher = async (path, opts = {}) => {
    if (opts.body) posts.push([path, JSON.parse(opts.body)]);
    return { ok: true, status: 200, json: async () => ({ ok: true, on: true, round: { id: "r1", on: true }, agents: [] }) };
  };
  return { posts, L: createLiveRound({ fetcher, now: () => 1000 }) };
}

test("a live answer posts his words with it", async () => {
  const { posts, L } = harness();
  L.answered("s1", 2, { loop: "L-3" }, "Drop it.\n(App note: Casey is answering ...)");
  await new Promise((r) => setTimeout(r, 0));
  const [path, body] = posts.find(([p]) => p === "api/round/answered");
  assert.equal(path, "api/round/answered");
  assert.deepEqual(body, { session_id: "s1", n: 2, text: "Drop it.\n(App note: Casey is answering ...)" });
});

test("no words: the post is as before", async () => {
  const { posts, L } = harness();
  L.answered("s1", 1, {});
  L.answered("s1", 1, {}, "   ");
  await new Promise((r) => setTimeout(r, 0));
  for (const [, body] of posts.filter(([p]) => p === "api/round/answered")) assert.deepEqual(body, { session_id: "s1", n: 1 });
});

test("his words are capped", async () => {
  const { posts, L } = harness();
  L.answered("s1", 1, {}, "x".repeat(5000));
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(posts.find(([p]) => p === "api/round/answered")[1].text.length, 4000);
});
