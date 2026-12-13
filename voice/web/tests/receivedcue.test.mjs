// A quiet send's "Received." at once, the reply waits for it (receivedcue.js; V-021).
// Casey, 2026-12-09 (about 12:30 PM): [the owner's words, omitted]
// and "It should delay you from speaking a
// little bit." On his phone the line waited 4.9 s for the delivery, then 17.9 s behind a reply
// of OperatorLab that began meanwhile (client.log 12:29:01.6 his words ended, 12:29:24.8 said).
//   node web/tests/receivedcue.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sayReceivedNow, receivedRoute, RECEIVED_LINE, RECEIVED_GAP_MS } from "../receivedcue.js";
import { SpeechQueue } from "../audio.js";

let n = 0;
const t = async (name, fn) => {
  await fn();
  n++;
  console.log(`ok ${name}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 4000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await sleep(2);
  }
};

/** An audio element with a position that moves only while it plays. */
class FakeAudio {
  constructor(log) {
    Object.assign(this, { log, paused: true, ended: false, currentTime: 0, srcSets: 0 });
  }
  set src(v) {
    this._src = v;
    this.srcSets++;
    this.currentTime = 0;
    this.ended = false;
  }
  get src() {
    return this._src;
  }
  play() {
    this.paused = false;
    this.log.push(`play:${this.currentTime}`);
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
    this.log.push("pause");
  }
  removeAttribute() {}
  load() {}
  tick(s) {
    if (!this.paused) this.currentTime += s;
  }
  end() {
    this.ended = true;
    this.onended?.();
  }
}
/** The speech queue with one element; fetch(text) may be replaced to hold a clip back. */
function rig({ fetch = (text) => Promise.resolve(new Blob([text])) } = {}) {
  const calls = [];
  const el = new FakeAudio(calls);
  const sounded = []; // texts in the order they started sounding
  const q = new SpeechQueue({ budget: null, tickMs: 5, createAudio: () => el, fetchAudio: (text) => fetch(text), onPlay: (item) => sounded.push(item.text) });
  return { q, el, calls, sounded };
}
/** The cue's own player: ends after ms; records what the reply was doing while it played. */
function cuePlayer(ms = 20, check = () => null) {
  const p = { played: [], during: [], endedAt: null };
  p.play = (blob) =>
    new Promise((r) => {
      p.played.push(blob);
      p.during.push(check());
      setTimeout(() => ((p.endedAt = Date.now()), r(true)), ms);
    });
  return p;
}
const clip = async (line) => new Blob([line]);

await t("nothing speaking: the cue goes first in the queue at once; a reply that comes after waits for it", async () => {
  const { q, el, sounded } = rig();
  const logs = [];
  const d = await sayReceivedNow(RECEIVED_LINE, { queue: q, speak: () => q.enqueue(RECEIVED_LINE, {}, { system: true, received: true }), clip, play: () => assert.fail("not on its own player"), log: (ev, x) => logs.push({ ev, ...x }), info: { fromVoiceMs: 420 } });
  assert.equal(d.route, "queue");
  q.enqueue("The reply that began meanwhile.", {}, { turn_id: "t1", index: 0 });
  await until(() => sounded.length === 1);
  assert.equal(sounded[0], RECEIVED_LINE, "the cue sounds first");
  el.end();
  await until(() => sounded.length === 2);
  assert.equal(sounded[1], "The reply that began meanwhile.", "the reply starts just after it");
  assert.equal(logs[0].ev, "received-cue");
  assert.equal(logs[0].fromVoiceMs, 420, "the timing from the end of his words is logged");
  assert.equal(logs[0].act, "queued");
  q.flush();
});

await t("a reply speaking: paused where it is for the cue, then on from the same place (no restart, nothing dropped)", async () => {
  const { q, el, calls, sounded } = rig();
  q.enqueue("First sentence of the reply.", {}, { turn_id: "t2", index: 0 });
  q.enqueue("Second sentence.", {}, { turn_id: "t2", index: 1 });
  await until(() => q.started === q.playing && q.playing);
  el.tick(1.25);
  const item = q.playing;
  const srcBefore = el.srcSets;
  const cp = cuePlayer(20, () => ({ paused: q.paused, elPaused: el.paused, at: el.currentTime }));
  const logs = [];
  let resumedAt = null;
  const origResume = q.resume.bind(q);
  q.resume = () => ((resumedAt = Date.now()), origResume());
  const d = await sayReceivedNow(RECEIVED_LINE, { queue: q, speak: () => assert.fail("not queued behind the reply"), clip, play: cp.play, log: (ev, x) => logs.push({ ev, ...x }) });
  assert.equal(d.route, "over");
  assert.deepEqual(cp.during[0], { paused: true, elPaused: true, at: 1.25 }, "the reply is silent and holds its place while the cue plays (never mixed over it)");
  assert.ok(resumedAt - cp.endedAt >= RECEIVED_GAP_MS - 5, "a small gap after the cue");
  assert.ok(resumedAt - cp.endedAt < RECEIVED_GAP_MS + 200, "and only a small one");
  assert.equal(q.paused, false, "resumed");
  assert.equal(q.playing, item, "the same sentence");
  assert.equal(el.srcSets, srcBefore, "no new source: nothing restarted");
  assert.equal(el.currentTime, 1.25, "from where it stopped");
  assert.equal(calls[calls.length - 1], "play:1.25");
  el.end();
  await until(() => sounded.length === 2);
  assert.deepEqual(sounded, ["First sentence of the reply.", "Second sentence."], "nothing skipped");
  assert.equal(logs[0].act, "played");
  assert.equal(logs[0].resumed, true);
  q.flush();
});

await t("a reply on its way (its clip still being made): it starts only after the cue", async () => {
  let release;
  const held = new Promise((r) => (release = r));
  const { q, sounded } = rig({ fetch: (text) => (text.startsWith("Reply") ? held : Promise.resolve(new Blob([text]))) });
  q.enqueue("Reply not started yet.", {}, { turn_id: "t3", index: 0 });
  await sleep(5);
  assert.equal(receivedRoute({ queue: q }), "over");
  let releasedDuringCue = false;
  const cp = cuePlayer(30, () => {
    release(new Blob(["Reply not started yet."]));
    return null;
  });
  const p = sayReceivedNow(RECEIVED_LINE, { queue: q, speak: () => assert.fail("not queued"), clip, play: cp.play });
  await sleep(15); // the reply's clip came during the cue
  releasedDuringCue = sounded.length === 0;
  await p;
  assert.ok(releasedDuringCue, "the reply did not start while the cue played");
  await until(() => sounded.length === 1);
  assert.equal(sounded[0], "Reply not started yet.");
  q.flush();
});

await t("a reply he paused stays paused; his pause during the cue keeps it paused", async () => {
  const { q, el } = rig();
  q.enqueue("A reply.", {}, { turn_id: "t4", index: 0 });
  await until(() => q.started === q.playing && q.playing);
  q.pause();
  const d = await sayReceivedNow(RECEIVED_LINE, { queue: q, speak: () => assert.fail("not queued"), clip, play: () => Promise.resolve(true) });
  assert.equal(d.route, "over-paused");
  assert.equal(q.paused, true, "his pause holds");
  q.resume();
  let mine = true;
  const p = sayReceivedNow(RECEIVED_LINE, { queue: q, speak: () => {}, clip, play: () => sleep(10).then(() => true), mayResume: () => mine });
  await sleep(1);
  mine = false; // tpPause during the cue
  await p;
  assert.equal(q.paused, true, "stays paused after his own pause");
  assert.equal(el.paused, true);
  q.flush();
});

await t("no clip in time: the reply goes on and the cue is said next in the queue (never lost)", async () => {
  const { q } = rig();
  q.enqueue("A reply.", {}, { turn_id: "t5", index: 0 });
  await until(() => q.started === q.playing && q.playing);
  let spoken = 0;
  const d = await sayReceivedNow(RECEIVED_LINE, { queue: q, speak: () => spoken++, clip: () => new Promise(() => {}), play: () => assert.fail("no clip"), clipWaitMs: 20 });
  assert.equal(d.act, "fallback");
  assert.equal(q.paused, false, "the reply was not left paused");
  assert.equal(spoken, 1);
  q.flush();
});

await t("his talk open (or muted, away, another device): speak()'s own rules decide; the reply is not touched", async () => {
  const { q } = rig();
  q.enqueue("A reply.", {}, { turn_id: "t6", index: 0 });
  await until(() => q.started === q.playing && q.playing);
  let spoken = 0;
  const d = await sayReceivedNow(RECEIVED_LINE, { queue: q, held: true, speak: () => spoken++, clip, play: () => assert.fail("no player") });
  assert.equal(d.route, "queue");
  assert.equal(spoken, 1);
  assert.equal(q.paused, false);
  q.flush();
});

// ---- the page: said at the acceptance, once; failures still said; other sends unchanged ----
const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const body = (name) => {
  const i = src.indexOf(`function ${name}(`);
  assert.ok(i >= 0, `${name} exists`);
  return src.slice(i, src.indexOf("\nfunction ", i + 1));
};

await t("app.js: the cue is said when the bridge accepts the message, not when the terminal has it", async () => {
  const change = body("onDeliveryChange");
  const acked = change.slice(change.indexOf('clog("send-acked"'), change.indexOf('clog("send-acked"') + 400);
  assert.match(acked, /if \(it\.ack && !it\.restored\) sayReceived\(it, "accepted"\)/, "at the send-acked step");
  assert.match(body("onDelivered"), /sayReceived\(it, "delivered"\)/, "delivery is only the backstop");
  const say = body("sayReceived");
  assert.match(say, /if \(it\.receivedCued\) return;\s*it\.receivedCued = true;/, "once per message");
  assert.match(say, /sayReceivedNow\(RECEIVED_LINE/, "through receivedcue.js");
  assert.match(say, /play: \(blob\) => playUpdateOver\(blob, [^)]*\), "received"\)/, "on its own cue player");
  assert.match(body("tpPause"), /receivedOverToken = null/, "his pause during the cue keeps the reply paused");
});

await t("app.js: a failed delivery is still reported; ordinary sends keep their delivered tick", async () => {
  const failed = body("onFailed");
  assert.match(failed, /statusChime\("send_failed"/);
  assert.match(failed, /speakSystem\(failText\(it\), \{/);
  assert.match(body("onDelivered"), /statusChime\("received", it\.id\)/, "the delivered tick for every send, as before");
});

console.log(`receivedcue: ${n} passed`);
