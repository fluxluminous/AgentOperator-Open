// Run: node voice/web/tests/clipbudget.test.mjs
// The time budget for a clip at the head of the queue (audio.js CLIP_BUDGET, 2026-11-12, Casey:
// "the text says 'getting audio', and then just stays stuck there"): a slow clip is reported, asked
// once more alongside the first ask, then given up (unheard, ESLOW) so the next sentence plays;
// two given up in a row drop the rest; paused time does not count. Budgets are scaled down.
import assert from "node:assert/strict";
import { SpeechQueue, stalledReason } from "../audio.js";

class FakeAudio {
  static all = [];
  constructor() { FakeAudio.all.push(this); this.src = ""; }
  play() { this.playing = true; this.paused = false; return Promise.resolve(); }
  pause() { this.playing = false; this.paused = true; }
  removeAttribute() {}
  load() {}
  end() { this.playing = false; this.ended = true; this.onended?.(); }
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const BUDGET = { slowMs: 100, retryMs: 300, skipMs: 900 }; // wide margins: the Mac is often loaded

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

/** fetch(text, n): how the n-th ask (0, 1, ...) for text behaves: a delay in ms, or Infinity. */
function setup(delayFor) {
  const asks = [];
  const log = { slow: [], errors: [], done: [], played: [] };
  const q = new SpeechQueue({
    budget: BUDGET,
    tickMs: 5,
    createAudio: () => new FakeAudio(),
    fetchAudio: (text, opts, signal, how) => {
      const n = asks.filter((a) => a.text === text).length;
      const ask = { text, n, again: Boolean(how?.again), aborted: null };
      asks.push(ask);
      return new Promise((res, rej) => {
        signal.addEventListener("abort", () => {
          ask.aborted = signal.reason?.stalled ? "stalled" : "plain";
          const e = new Error("aborted");
          e.name = "AbortError";
          rej(e);
        }, { once: true });
        const d = delayFor(text, n);
        if (d !== Infinity) setTimeout(() => res(Object.assign(new Blob([text]), { ask: n })), d);
      });
    },
    onSlow: (item, stage, ms) => log.slow.push(`${item.text}:${stage}`),
    onError: (err, item) => log.errors.push(`${item?.text}:${err.code || err.name}`),
    onDone: (item, heard) => log.done.push(`${item.text}:${heard ? "heard" : "unheard"}`),
    onPlay: (item) => {
      log.played.push(item.text);
      setTimeout(() => FakeAudio.all.at(-1).end(), 5); // each clip lasts 5 ms
    },
  });
  return { q, asks, log };
}
const until = async (cond, ms = 8000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await tick(5);
  }
};

await test("a fast clip plays, nothing slow is reported", async () => {
  const { q, asks, log } = setup(() => 5);
  q.enqueue("A.");
  q.enqueue("B.");
  await until(() => !q.isActive);
  assert.deepEqual(log.played, ["A.", "B."]);
  assert.deepEqual(log.slow, []);
  assert.equal(asks.length, 2);
});

await test("slow but within the budget: reported, asked again at retryMs, the first to land plays", async () => {
  // The first ask lands at 550 ms (after the retry at 300 ms): it plays; the second ask is aborted.
  const { q, asks, log } = setup((t, n) => (t === "A." && n === 0 ? 550 : t === "A." ? Infinity : 5));
  q.enqueue("A.");
  q.enqueue("B.");
  await until(() => !q.isActive);
  assert.deepEqual(log.played, ["A.", "B."]);
  assert.deepEqual(log.slow, ["A.:slow", "A.:retry"]);
  const a = asks.filter((x) => x.text === "A.");
  assert.equal(a.length, 2);
  assert.equal(a[1].again, true);
  assert.equal(a[1].aborted, "plain"); // the losing ask is stopped, not left hanging
  assert.deepEqual(log.errors, []);
});

await test("a stalled first ask is rescued by the second", async () => {
  const { q, asks, log } = setup((t, n) => (t === "A." && n === 0 ? Infinity : 5));
  q.enqueue("A.");
  await until(() => !q.isActive);
  assert.deepEqual(log.played, ["A."]);
  assert.equal(asks[0].aborted, "plain");
});

await test("never comes: given up at skipMs as ESLOW, unheard, aborted as stalled; the next sentence plays", async () => {
  const { q, asks, log } = setup((t) => (t === "A." ? Infinity : 5));
  const t0 = Date.now();
  q.enqueue("A.");
  q.enqueue("B.");
  await until(() => log.played.includes("B."));
  const ms = Date.now() - t0;
  assert.ok(ms >= BUDGET.skipMs && ms < BUDGET.skipMs + 600, `B started at ${ms} ms`);
  assert.deepEqual(log.slow, ["A.:slow", "A.:retry", "A.:skip"]);
  assert.deepEqual(log.errors, ["A.:ESLOW"]);
  assert.ok(log.done.includes("A.:unheard"));
  assert.deepEqual(asks.filter((x) => x.text === "A.").map((x) => x.aborted), ["stalled", "stalled"]);
  await until(() => !q.isActive);
  assert.ok(log.done.includes("B.:heard"));
});

await test("two given up in a row: the rest queued is dropped unheard, the queue goes idle", async () => {
  const { q, log } = setup(() => Infinity);
  for (const t of ["A.", "B.", "C.", "D."]) q.enqueue(t);
  await until(() => !q.isActive);
  assert.deepEqual(log.errors, ["A.:ESLOW", "B.:ESLOW"]);
  assert.deepEqual(log.done.sort(), ["A.:unheard", "B.:unheard", "C.:unheard", "D.:unheard"]);
  assert.ok(log.slow.includes("B.:drop"));
  // a new reply later gets a fresh try
  q.fetchAudio = async (text) => new Blob([text]);
  q.enqueue("E.");
  await until(() => log.played.includes("E."));
});

await test("one slow skip then a good clip resets the count (no drop)", async () => {
  const { q, log } = setup((t) => (t === "A." || t === "C." ? Infinity : 5));
  for (const t of ["A.", "B.", "C.", "D."]) q.enqueue(t);
  await until(() => !q.isActive);
  assert.deepEqual(log.played, ["B.", "D."]);
  assert.ok(!log.slow.some((s) => s.endsWith(":drop")));
});

await test("time paused by him does not count", async () => {
  const { q, log } = setup((t, n) => (n === 0 ? 450 : Infinity));
  q.enqueue("A.");
  await tick(10);
  q.pause();
  await tick(400); // paused: the budget clock stands still, so nothing is reported yet
  assert.deepEqual(log.slow, []);
  q.resume();
  await until(() => !q.isActive);
  assert.deepEqual(log.played, ["A."]);
});

await test("a flush while waiting ends the wait at once, nothing is reported", async () => {
  const { q, log } = setup(() => Infinity);
  q.enqueue("A.");
  await tick(200);
  q.flush();
  await tick(1000);
  assert.ok(!q.isActive);
  assert.deepEqual(log.errors, []);
  assert.deepEqual(log.slow, ["A.:slow"]);
});

await test("a clip whose audio never came is marked failed (the link dropped); one he skipped is not (2026-11-13)", async () => {
  const failed = [];
  const { q, log } = setup((t) => (t === "B." ? Infinity : 5));
  const done0 = q.onDone;
  q.onDone = (item, heard) => (done0(item, heard), !heard && failed.push(`${item.text}:${Boolean(item.failed)}`));
  q.fetchAudio = ((f) => (text, opts, signal, how) => (text === "C." ? Promise.reject(new TypeError("Load failed")) : f(text, opts, signal, how)))(q.fetchAudio);
  q.enqueue("A.");
  q.enqueue("B.");
  q.enqueue("C.");
  q.enqueue("D.");
  await until(() => !q.isActive);
  assert.deepEqual(log.played, ["A.", "D."]);
  assert.deepEqual(failed, ["B.:true", "C.:true"]);
  // Flushed (a stop): unheard, not failed.
  const { q: q2 } = setup(() => 5);
  const marks = [];
  q2.onDone = (item, heard) => marks.push(Boolean(item.failed));
  q2.enqueue("E.");
  q2.enqueue("F.");
  q2.flush();
  assert.deepEqual(marks, [false, false]);
});

await test("prefetch ahead within a small budget of words: always the next two, more only while short", async () => {
  const asks = [];
  const q = new SpeechQueue({
    budget: null, prefetch: 4, prefetchChars: 30, createAudio: () => new FakeAudio(),
    fetchAudio: (text) => (asks.push(text), new Promise(() => {})),
  });
  q._warm = true; // a clip of this run already sounded
  for (const t of ["One two.", "Three four.", "Five six.", "A much longer seventh sentence here."]) q.items.push({ text: t, opts: {}, meta: {}, promise: null });
  q._fillPrefetch();
  assert.deepEqual(asks, ["One two.", "Three four.", "Five six."]); // 8 + 11 + 9 = 28 <= 30; the fourth would pass it
});

await test("a reply after the queue went quiet asks for its first clip alone, the rest once it sounds", async () => {
  // 2026-11-28: the phone voice makes clips side by side, so asking for four sentences at the
  // start of a reply made the first one two to three times slower to arrive. Only a flush used
  // to start a run cold; a queue that ran dry kept fetching four at once.
  const asks = [];
  const pending = new Map();
  const q = new SpeechQueue({
    budget: null, prefetch: 4, prefetchChars: 500, createAudio: () => new FakeAudio(),
    fetchAudio: (text) => (asks.push(text), new Promise((res) => pending.set(text, () => res(new Blob([text]))))),
    onPlay: () => setTimeout(() => FakeAudio.all.at(-1).end(), 5),
  });
  const run = async (texts) => {
    const from = asks.length;
    for (const t of texts) q.enqueue(t);
    assert.deepEqual(asks.slice(from), [texts[0]], "only the first sentence is asked for at the start");
    pending.get(texts[0])();
    await until(() => asks.length - from === texts.length); // it sounds: the rest are asked for
    assert.deepEqual(asks.slice(from), texts);
    for (const t of texts.slice(1)) pending.get(t)();
    await until(() => !q.isActive);
  };
  await run(["One.", "Two.", "Three."]);
  await run(["Four.", "Five.", "Six."]); // the next reply, after the queue ran dry
});

await test("the first clip of a run is marked cold, the next sentence asked while it starts is not", async () => {
  const marks = [];
  const q = new SpeechQueue({
    budget: null, prefetch: 4, createAudio: () => new FakeAudio(),
    fetchAudio: async (text) => new Blob([text]),
    onPlay: (item) => (marks.push(`${item.text}:${item.cold}`), setTimeout(() => FakeAudio.all.at(-1).end(), 5)),
  });
  q.enqueue("A.");
  q.enqueue("B.");
  await until(() => !q.isActive);
  q.enqueue("C.");
  await until(() => !q.isActive);
  assert.deepEqual(marks, ["A.:true", "B.:false", "C.:true"]);
});

await test("stalledReason is an AbortError marked stalled", () => {
  const r = stalledReason();
  assert.equal(r.name, "AbortError");
  assert.equal(r.stalled, true);
});

console.log(`\n${passed} passed`);
