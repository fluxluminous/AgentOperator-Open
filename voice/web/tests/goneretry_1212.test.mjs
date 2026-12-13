// Run: node web/tests/goneretry_1212.test.mjs
// Casey, Dec 12, about 5:24 PM: [the owner's words, omitted]
// A send whose session was not there is tried again by the bridge
// (sessions.py _retry_gone), same id: the phone shows "Trying again" (code retrying, again), then
// delivered when it lands; failed only once the bridge gives up. It never holds the round as "sending".
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Deliveries } from "../delivery.js";

let passed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);

function rig() {
  let t = 0;
  let timers = [];
  let seq = 0;
  const known = new Map();
  const posts = [];
  const d = new Deliveries({
    post: async (it) => {
      posts.push(it.id);
      if (known.has(it.id)) return { ...known.get(it.id), duplicate: true };
      const v = { id: it.id, turn_id: `t-${it.id}`, session_id: it.sid, state: "queued" };
      known.set(it.id, v);
      return v;
    },
    query: async (ids) => ({ items: Object.fromEntries(ids.filter((i) => known.has(i)).map((i) => [i, known.get(i)])) }),
    store: { put: () => {}, del: () => {} },
    now: () => t,
    setTimer: (f, ms) => { const id = ++seq; timers.push({ id, at: t + ms, f }); return id; },
    clearTimer: (id) => { timers = timers.filter((x) => x.id !== id); },
  });
  const advance = async (ms) => {
    const end = t + ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const next = timers[0];
      if (!next || next.at > end) break;
      timers.shift();
      t = next.at;
      next.f();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    }
    t = end;
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  const set = (id, v) => known.set(id, { ...known.get(id), ...v });
  return { d, advance, set, posts };
}

test("gone, tried again in the background, then delivered: ends delivered, posted once", async () => {
  const { d, advance, set, posts } = rig();
  await d.add({ id: "g1", sid: "s", text: "hello" });
  set("g1", { state: "typing", code: "retrying", reason: "the terminal could not be reached, trying again", again: true });
  await advance(3000);
  const it = d.get("g1");
  assert.equal(it.state, "typing");
  assert.equal(it.code, "retrying");
  assert.equal(it.again, true);
  assert.equal(d.pending("s").length, 1);
  set("g1", { state: "delivered", code: null, reason: null, again: undefined });
  await advance(3000);
  assert.equal(d.get("g1").state, "delivered");
  assert.equal(d.pending("s").length, 0);
  assert.deepEqual(posts, ["g1"], "never posted again: the bridge retries under the same id");
});

test("a stream event for another device: the same item goes from trying again to delivered", async () => {
  const { d, advance } = rig();
  await d.add({ id: "g2", sid: "s", text: "hi" });
  d.apply({ id: "g2", turn_id: "t-g2", state: "typing", code: "retrying", again: true });
  assert.equal(d.get("g2").again, true);
  d.apply({ id: "g2", turn_id: "t-g2", state: "delivered" });
  await advance(10);
  assert.equal(d.get("g2").state, "delivered");
});

test("failed only after the bridge gives up", async () => {
  const { d, advance, set } = rig();
  await d.add({ id: "g3", sid: "s", text: "late" });
  set("g3", { state: "typing", code: "retrying", again: true });
  await advance(3000);
  assert.equal(d.get("g3").state, "typing");
  set("g3", { state: "failed", code: "gone", reason: "its terminal window closed", again: undefined });
  await advance(3000);
  assert.equal(d.get("g3").state, "failed");
  assert.equal(d.get("g3").code, "gone");
});

test("rapidFacts: a send tried again in the background is not 'sending' (round movement unchanged)", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const line = src.split("\n").find((l) => /^\s*sending: Boolean\(dictating\(\)/.test(l));
  assert.ok(line, "rapidFacts sending line");
  assert.match(line, /deliveries\.pending\(sid\)\.some\(\(x\) => !x\.again\)/);
});

for (const [n, f] of tests) {
  await f();
  passed++;
  console.log(`ok - ${n}`);
}
console.log(`${passed} passed`);
