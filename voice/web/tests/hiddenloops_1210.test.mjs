// Only an answer holds a loop (Dec 10, 2026). His rulings that day: the number reflects what truly needs
// him; "the issue of not actually seeing all of the truly open rounds is definitely important". An empty
// reply, a question back or a request for context ([the owner's words, omitted], "what are you referring to")
// never holds a loop out of his round and his number; the fleet's loopfeed.py has the same rule
// (asked_back, context_ask, holds_as_answer). Neutral names only.
//   node --test voice/web/tests/hiddenloops_1210.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createLoopFeed } from "../loopfeed.js";
import { isQuestionBack, isContextAsk, holdsAsAnswer } from "../loopround.js";

const here = dirname(fileURLToPath(import.meta.url));
const NOW = new Date(2026, 11, 10, 14, 0, 0).getTime();
const ITEM = { ref: "builder@mac1/L-4", id: "L-4", agent: "builder", machine: "mac1", sid: "s-b", line: "Print now?", source: "question", sig: "s4", due: "", since: "2026-12-08" };

test("a request for context is a question back, with or without its question mark", () => {
  for (const t of ["Which one?", "I need more context", "what are you referring to", "What do you mean.", "I don't know what you're asking"]) {
    assert.ok(isQuestionBack(t), t);
    assert.ok(!holdsAsAnswer(t), t);
  }
  assert.ok(isContextAsk("more context please"));
  assert.ok(!isContextAsk("Matte, and add more context to the label once the parts arrive next week please"));
  for (const t of ["Yes.", "Go ahead", "Print it in black"]) assert.ok(!isQuestionBack(t) && holdsAsAnswer(t), t);
  assert.ok(!holdsAsAnswer("") && !holdsAsAnswer("   ") && !holdsAsAnswer(undefined));
});

async function feedWith() {
  const posts = [];
  const feed = createLoopFeed({
    on: () => true, round: () => true, now: () => NOW,
    fetcher: async (url, opts) => {
      if (String(url).includes("loops/answered")) posts.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({ on: true, items: [{ ...ITEM }] }) };
    },
  });
  await feed.tick(true);
  return { feed, posts, n: () => feed.count({ activeId: "", here: true }).reduce((a, x) => a + x.n, 0) };
}

test("record holds the loop only for an answer with words", async () => {
  const { feed, posts, n } = await feedWith();
  assert.equal(n(), 1);
  feed.record("s-b", { ref: ITEM.ref, sig: ITEM.sig }, {}, "");
  feed.record("s-b", { ref: ITEM.ref, sig: ITEM.sig }, {}, "I need more context");
  feed.record("s-b", { ref: ITEM.ref, sig: ITEM.sig });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(n(), 1, "no hold: still on his number");
  assert.deepEqual(posts, []);
  feed.record("s-b", { ref: ITEM.ref, sig: ITEM.sig }, {}, "Yes, print it.", { note: false });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(n(), 0);
  assert.deepEqual(posts, [{ ref: ITEM.ref, sig: ITEM.sig, sid: "s-b", text: "Yes, print it.", note: false }]);
});

test("in app.js: the one-agent round sends his words so the bridge can tell an answer, and never notes them", () => {
  const app = readFileSync(join(here, "..", "app.js"), "utf8");
  assert.match(app, /loops\(\)\.record\(id, rt\.loop, \{ round: "agent" \}, text, \{ note: false \}\)/);
});
