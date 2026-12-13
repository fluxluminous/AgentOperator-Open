// spokenlog.test.mjs: the spoken log (spokenlog.js; Casey, Dec 10 about 12:30 PM: [the owner's words, omitted]
// ). The records, the batcher, the
// queue's events (queued, started, finished, cut, dropped), and a lint: a new way to make speech that
// does not go through the logged paths fails here.
//   node --test voice/web/tests/spokenlog.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { SpeechQueue } from "../audio.js";
import { SpokenLog, recordOf, kindOf, byOf, newSaidId, TEXT_MAX } from "../spokenlog.js";
import { speakPath } from "../heardagain.js";

const WEB = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = (f) => readFileSync(join(WEB, f), "utf8");

// ---------- the records ----------

test("kind: from the caller's flags, an explicit spokenKind first", () => {
  assert.equal(kindOf({ turn_id: "t", index: 0 }), "reply");
  assert.equal(kindOf({ system: true, agentName: true }), "name");
  assert.equal(kindOf({ rapidText: true, roundOpening: true, turn_id: "t" }), "opening");
  assert.equal(kindOf({ handoffOpening: true, turn_id: "h" }), "handoff-opening");
  assert.equal(kindOf({ rapidText: true, loopQ: "L-3" }), "loop-question");
  assert.equal(kindOf({ system: true, blocked: true }), "blocked");
  assert.equal(kindOf({ system: true, attention: true }), "attention");
  assert.equal(kindOf({ system: true, updateLine: true }), "update");
  assert.equal(kindOf({ fastAck: true }), "ack");
  assert.equal(kindOf({ system: true, received: true }), "ack");
  assert.equal(kindOf({ force: true, preview: true }), "test");
  assert.equal(kindOf({ outage: true }), "back-online");
  assert.equal(kindOf({ sysVoice: true }), "system");
  assert.equal(kindOf({ system: true, spokenKind: "card" }), "card");
});

test("by: his press, a replay, Previous or a test is his; the rest is the app's", () => {
  assert.equal(byOf({ force: true }), "him");
  assert.equal(byOf({ replay: true }), "him");
  assert.equal(byOf({ pressed: true }), "him");
  assert.equal(byOf({ turn_id: "t", fromStart: true }), "app");
});

test("a record: the words, the lead-in, the turn and sentence, the path and the explicit why", () => {
  const r = recordOf("queued", { t: 5, text: "The build passed.", lead: "From earlier:", voice: "af_heart", sid: "S1", name: "CoinBot",
    meta: { turn_id: "t9", index: 2, earlier: true, via: "unheard-enter" }, said: "ab-1", path: "checkUnheard<playSessionHeld" });
  assert.deepEqual(r, { t: 5, stage: "queued", said: "ab-1", kind: "reply", text: "The build passed.", lead: "From earlier:", sid: "S1",
    name: "CoinBot", voice: "af_heart", turn: "t9", index: 2, path: "checkUnheard<playSessionHeld", why: "unheard-enter", by: "app", flags: ["earlier"] });
  assert.equal(recordOf("started", { text: "x".repeat(TEXT_MAX + 50) }).text.length, TEXT_MAX);
  assert.equal(recordOf("refused", { text: "Hi", guard: "muted" }).guard, "muted");
  assert.match(newSaidId("dev-abcdef"), /^abcd-[0-9a-z]+-[0-9a-z]+$/);
  assert.notEqual(newSaidId("d"), newSaidId("d"));
});

// ---------- the batcher ----------

function manualTimers() {
  const due = [];
  return { setTimer: (f, ms) => (due.push({ f, ms }), due.length), clearTimer: () => {}, due, run: () => { const x = due.splice(0); x.forEach((d) => d.f()); } };
}

test("batched and fire and forget: one post for many records, none while one is on its way", async () => {
  const posts = [];
  let release;
  const tm = manualTimers();
  const log = new SpokenLog({ post: (b) => (posts.push(b), new Promise((r) => (release = r))), ...tm });
  for (let i = 0; i < 5; i++) log.add({ t: i, stage: "queued" });
  assert.equal(posts.length, 0, "nothing sent inside add()");
  tm.run();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].recs.length, 5);
  log.add({ t: 9 });
  log.flush();
  assert.equal(posts.length, 1, "one batch at a time");
  release();
  await new Promise((r) => setTimeout(r, 0));
  tm.run();
  assert.equal(posts.length, 2);
});

test("bounded: past max the oldest go, counted in the next batch's dropped; a failed post keeps them", async () => {
  const posts = [];
  let fail = true;
  const tm = manualTimers();
  const log = new SpokenLog({ max: 3, batch: 10, post: (b) => (posts.push(b), fail ? Promise.reject(new Error("down")) : Promise.resolve()), ...tm });
  for (let i = 0; i < 5; i++) log.add({ t: i });
  assert.deepEqual(log.buf.map((r) => r.t), [2, 3, 4]);
  log.flush();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(posts[0].dropped, 2);
  assert.deepEqual(log.buf.map((r) => r.t), [2, 3, 4], "kept for after the gap");
  fail = false;
  log.flush();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(posts[1].dropped, 2, "the count goes with the next batch that is sent");
  assert.equal(log.buf.length, 0);
});

test("a post that throws never reaches the caller", () => {
  const log = new SpokenLog({ post: () => { throw new Error("boom"); }, setTimer: (f) => (f(), 1), clearTimer: () => {} });
  assert.doesNotThrow(() => log.add({ t: 1 }));
});

// ---------- the queue's events ----------

class FakeAudio {
  constructor() { this.src = ""; this.currentTime = 0; this.duration = 3.2; }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; }
  removeAttribute() {}
  load() {}
  end() { this.currentTime = this.duration; this.onended?.(); }
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 5000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await tick(5);
  }
};

function rig({ shouldPlay = () => true, autoEnd = true } = {}) {
  const ev = [];
  const audios = [];
  const q = new SpeechQueue({
    budget: null,
    tickMs: 5,
    createAudio: () => { const a = new FakeAudio(); audios.push(a); return a; },
    fetchAudio: (text, opts, signal, how, item) => (ev.push(["fetch", item?.meta?.index ?? null]), new Promise((res) => setTimeout(() => res(new Blob([text])), 2))),
    shouldPlay,
    onPlay: () => { if (autoEnd) setTimeout(() => audios.at(-1).end(), 2); },
    onEvent: (stage, item, extra) => ev.push([stage, item.meta.index ?? null, extra.why ?? null, extra.path ?? null]),
    pathNow: () => "stopForTalk<onSpeechStart",
  });
  return { q, ev, audios };
}

test("every item: queued, started, finished; the fetch is told which item it is for", async () => {
  const { q, ev } = rig();
  q.enqueue("One.", {}, { turn_id: "t", index: 0 });
  q.enqueue("Two.", {}, { turn_id: "t", index: 1 });
  assert.equal(q.enqueued, 2);
  await until(() => !q.isActive);
  const stages = ev.filter((e) => e[0] !== "fetch").map((e) => `${e[0]}:${e[1]}`);
  assert.deepEqual(stages, ["queued:0", "queued:1", "started:0", "finished:0", "started:1", "finished:1"]);
  assert.ok(ev.some((e) => e[0] === "fetch" && e[1] === 0), "fetchAudio got the item");
});

test("a guard at play time: dropped with why, never started", async () => {
  const { q, ev } = rig({ shouldPlay: (it) => it.meta.index !== 0 });
  q.enqueue("One.", {}, { turn_id: "t", index: 0 });
  q.enqueue("Two.", {}, { turn_id: "t", index: 1 });
  await until(() => !q.isActive);
  assert.deepEqual(ev.find((e) => e[0] === "dropped"), ["dropped", 0, "refused-at-play", null]);
  assert.ok(!ev.some((e) => e[0] === "started" && e[1] === 0));
});

test("a flush while it sounds: cut, with why and the caller's path; what waited is dropped", async () => {
  const { q, ev } = rig({ autoEnd: false });
  q.enqueue("One.", {}, { turn_id: "t", index: 0 });
  q.enqueue("Two.", {}, { turn_id: "t", index: 1 });
  await until(() => ev.some((e) => e[0] === "started"));
  q.flush("his-talk");
  assert.deepEqual(ev.find((e) => e[0] === "cut"), ["cut", 0, "flush:his-talk", "stopForTalk<onSpeechStart"]);
  assert.deepEqual(ev.find((e) => e[0] === "dropped"), ["dropped", 1, "flush:his-talk", "stopForTalk<onSpeechStart"]);
});

test("a skip: cut with why skip; Previous queues its copies as his", async () => {
  const { q, ev } = rig({ autoEnd: false });
  q.enqueue("One.", {}, { turn_id: "t", index: 0 });
  await until(() => ev.some((e) => e[0] === "started"));
  q.skip("next");
  await until(() => ev.some((e) => e[0] === "cut"));
  assert.equal(ev.find((e) => e[0] === "cut")[2], "skip:next");
  q.flush();
});

test("the path skips the speech machinery itself: the callers of speak are named", () => {
  const stack = ["spokenPathNow@x:1:1", "spokenEvent@x:1:1", "_ev@x:1:1", "enqueue@x:1:1", "speakRun@x:1:1", "speak@x:1:1", "onSentence@x:1:1", "handleEvent@x:1:1"].join("\n");
  assert.equal(speakPath(stack, 4, new Set(["spokenPathNow", "spokenEvent", "_ev", "enqueue", "speakRun"])), "onSentence<handleEvent");
});

// ---------- the lint: every way to speech goes through a logged path ----------

const files = readdirSync(WEB).filter((f) => f.endsWith(".js"));
const app = src("app.js");
const fnBody = (text, head) => {
  const i = text.indexOf(head);
  assert.ok(i >= 0, `missing: ${head}`);
  const open = text.indexOf("{", i + head.length - 1);
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    if (text[k] === "{") depth++;
    else if (text[k] === "}" && --depth === 0) return text.slice(i, k + 1);
  }
  return text.slice(i);
};
/** The functions (by name) that hold each occurrence of `needle` in app.js. */
function holders(text, needle) {
  const out = [];
  let at = text.indexOf(needle);
  while (at >= 0) {
    const before = text.slice(0, at);
    if (before.endsWith("function ")) {
      at = text.indexOf(needle, at + needle.length); // its own definition
      continue;
    }
    const m = [...before.matchAll(/\n(?:async )?function (\w+)\(|\n(?:const|let) (\w+) = (?:new |\(|async )/g)].at(-1);
    out.push(m ? m[1] || m[2] : "?");
    at = text.indexOf(needle, at + needle.length);
  }
  return out.sort();
}

test("lint: the queue logs every item it is given and every end (audio.js)", () => {
  const audio = src("audio.js");
  assert.match(fnBody(audio, "  enqueue(text, opts = {}, meta = {}) {"), /this\._ev\("queued", item\)/);
  assert.match(fnBody(audio, "  _done(item, heard) {"), /this\._ev\(heard \? "finished" : item\.sounded \? "cut" : "dropped"/);
  assert.match(fnBody(audio, "  replayPrevious() {"), /this\._ev\("queued", it/);
  assert.match(audio, /this\._ev\("started", item\)/);
  assert.match(app, /const queue = new SpeechQueue\(\{\n  onEvent: spokenEvent,\n  pathNow: spokenPathNow,/, "app.js wires the queue's events to the log");
});

test("lint: no speech engine of the browser, anywhere", () => {
  for (const f of files) assert.doesNotMatch(src(f), /speechSynthesis|SpeechSynthesisUtterance/, `${f}: use speak() (spoken log)`);
});

test("lint: an audio player that may sound speech is one of the logged ones", () => {
  // A new one: log what it says (spokenOver or the queue) and add it here with the function it is in.
  assert.deepEqual(holders(app, "makeAudio()"), ["cues", "playBlend", "playUpdateOver", "queue"].sort());
  for (const f of files.filter((f) => !["app.js", "native-engine.js", "cues.js", "audio.js"].includes(f))) {
    assert.doesNotMatch(src(f), /new Audio\(|makeAudio\(\)/, `${f}: a new audio player must log what it says (spokenlog.js)`);
  }
  assert.match(fnBody(app, "function playUpdateOver("), /spokenOver\("started", what\)/);
  assert.match(fnBody(app, "async function playBlend("), /spokenOver\("started"/);
});

test("lint: clips are asked only by the logged paths (the queue's fetch, warmers, the cue player's lines)", () => {
  assert.deepEqual(holders(app, "api.tts("), ["ttsWithRetry"]);
  // ttsCached: the queue's fetch (said rides along), and clips made ahead or for the cue player,
  // whose playing is logged by spokenOver. A new caller: make sure what it plays is logged, then add it.
  assert.deepEqual(holders(app, "ttsCached("), ["prefetchOpening", "queue", "rapidPrefetch", "sayReceived", "sayUpdateOver", "sendText", "warmUpdateLines"].sort());
  assert.match(app, /fetchAudio: \(text, opts, signal, how, item\) => ttsCached\(text, item\?\.said \? \{ \.\.\.opts, said: item\.said \} : opts, signal, how\)/);
  for (const f of files.filter((f) => f !== "api.js" && f !== "app.js")) assert.doesNotMatch(src(f), /api\.tts\(|"api\/tts"/, `${f}: clips go through ttsCached in app.js`);
});

test("lint: queue.enqueue is called only by speakRun and the resume after a barge-in (both logged by the queue)", () => {
  assert.deepEqual(holders(app, "queue.enqueue("), ["settleBargeIn", "speakRun"]);
  for (const f of files.filter((f) => f !== "app.js" && f !== "audio.js")) assert.doesNotMatch(src(f), /\bqueue\.enqueue\(/, f);
});

test("lint: every way out of speakRun that does not queue names its guard (refused or held)", () => {
  const body = fnBody(app, "function speakRun(text, sessionId, meta) {");
  const lines = body.split("\n");
  lines.forEach((l, i) => {
    if (!/\breturn\b/.test(l) || /^\s*\/\//.test(l)) return;
    const prev = lines.slice(0, i).reverse().find((x) => x.trim() && !/^\s*\/\//.test(x)) || "";
    assert.ok(/speakNot\(/.test(l) || /speakNot\(/.test(prev), `speakRun line without its guard: ${l.trim()}`);
  });
  const speak = fnBody(app, "function speak(text, sessionId = state.activeId, meta = {}) {");
  assert.match(speak, /spokenNotSaid\(text, sessionId, meta, speakNo \|\| "unknown"\)/);
});

test("lint: the spoken log never goes into client.log (its own endpoint)", () => {
  assert.match(src("api.js"), /spoken\(body\) \{\n\s*return req\("POST", "api\/spoken"/);
  assert.doesNotMatch(fnBody(app, "function spokenEvent("), /clog\(/);
});
