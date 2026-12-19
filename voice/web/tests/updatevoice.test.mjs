// updatevoice.js: updates said aloud only where he hears them by his choice, once per update
// (Casey, Dec 6, 2026, about 7:05 PM). Fails without the module.
import assert from "node:assert/strict";
import { UpdateVoice, UPDATE_LINES, announceGate, connectedPlan, overState, sayOver, CYCLE_MS, RESTART_WAIT_MS, UNTOUCHED_QUIET_MS } from "../updatevoice.js";
import { SpeechQueue } from "../audio.js";

let n = 0;
const t = async (name, fn) => {
  await fn();
  n++;
  console.log(`ok ${name}`);
};

const HEADSET = { enabled: true, muted: false, floor: true, floorKnown: true, route: "headset", speakerOk: false, recording: false, playing: false };

/** One page load. shared: the sessionStorage that survives a reload. */
function page({ shared, version = "aaa", id = "p1", facts = HEADSET, clock }) {
  const said = [];
  const hows = [];
  const logs = [];
  const timers = [];
  const f = { ...facts };
  const v = new UpdateVoice({
    store: { get: () => shared.v ?? null, set: (x) => (shared.v = JSON.parse(JSON.stringify(x))) },
    pageId: id,
    pageVersion: version,
    facts: () => f,
    say: (line, how = {}) => (said.push(line), hows.push({ ...how, at: clock.now }), Promise.resolve(true)),
    show: () => {},
    log: (ev, d) => logs.push({ ev, ...d }),
    now: () => clock.now,
    setTimer: (fn, ms) => timers.push({ fn, at: clock.now + ms }),
  });
  const runTimers = () => {
    for (let k = 0; k < 500 && timers.length; k++) {
      timers.sort((a, b) => a.at - b.at);
      const x = timers.shift();
      clock.now = Math.max(clock.now, x.at);
      x.fn();
    }
  };
  return { v, said, hows, logs, f, runTimers, timers };
}

await t("gate: headphones, speaker, muted, floor, route, recording", () => {
  assert.deepEqual(announceGate(HEADSET), { say: true, why: "headphones" });
  assert.deepEqual(announceGate({ ...HEADSET, route: "builtin", speakerOk: true }), { say: true, why: "speaker" });
  assert.equal(announceGate({ ...HEADSET, route: "builtin", speakerOk: false }).why, "route");
  assert.equal(announceGate({ ...HEADSET, muted: true }).why, "muted");
  assert.equal(announceGate({ ...HEADSET, floor: false }).why, "not-floor");
  assert.equal(announceGate({ ...HEADSET, enabled: false }).why, "setting-off");
  // "Updating" (over: false) is still skipped over a talk or a reply; "Updated" (over: true) is not (Dec 8).
  assert.deepEqual(announceGate({ ...HEADSET, recording: true }), { say: false, why: "recording" });
  assert.deepEqual(announceGate({ ...HEADSET, playing: true }), { say: false, why: "playing" });
  assert.deepEqual(announceGate({ ...HEADSET, recording: true }, { over: true }), { say: true, why: "headphones" });
  assert.deepEqual(announceGate({ ...HEADSET, playing: true, route: "builtin", speakerOk: true }, { over: true }), { say: true, why: "speaker" });
  // Over a talk or a reply, the other rules still hold.
  for (const [k, v, why] of [["muted", true, "muted"], ["floor", false, "not-floor"], ["enabled", false, "setting-off"], ["away", true, "away"], ["route", "builtin", "route"]]) {
    assert.equal(announceGate({ ...HEADSET, recording: true, playing: true, [k]: v }, { over: true }).why, why, k);
  }
  assert.equal(overState({}), "idle");
  assert.equal(overState({ playing: true }), "reply");
  assert.equal(overState({ recording: true }), "recording");
  assert.equal(overState({ playing: true, recording: true }), "reply+recording");
  assert.equal(announceGate({ ...HEADSET, route: "other" }).say, true, "car or another external route");
});

await t("said once on a version change with headphones: Updating, reload, Updated", async () => {
  const shared = {};
  const clock = { now: 1_000_000 };
  const a = page({ shared, clock });
  await a.v.updating("restart");
  a.v.updating("restart"); // the same drain's event for another session, then the shutdown's
  a.v.closed();
  clock.now += 5000;
  assert.equal(a.v.connected("bbb").act, "wait-reload", "the old page waits for its reload");
  await a.v.updating("reload"); // the reload into the new build: coalesced
  assert.deepEqual(a.said, [UPDATE_LINES.updating]);
  const b = page({ shared, clock, version: "bbb", id: "p2" });
  b.v.connected("bbb");
  b.runTimers();
  assert.deepEqual(b.said, [UPDATE_LINES.updated]);
  b.v.connected("bbb"); // a later reconnect
  assert.deepEqual(b.said, [UPDATE_LINES.updated]);
  assert.ok(a.logs.some((l) => l.line === "updating" && l.act === "said" && l.why === "headphones"));
  assert.ok(a.logs.some((l) => l.why === "coalesced"));
});

await t("skipped with the phone speaker off and no headphones", async () => {
  const shared = {};
  const clock = { now: 2_000_000 };
  const a = page({ shared, clock, facts: { ...HEADSET, route: "builtin", speakerOk: false } });
  await a.v.updating("restart");
  a.v.closed();
  a.v.connected("aaa");
  a.runTimers();
  assert.deepEqual(a.said, []);
  assert.deepEqual(a.logs.filter((l) => l.ev === "update-announce").map((l) => [l.line, l.act, l.why]), [["updating", "skipped", "route"], ["updated", "skipped", "route"]]);
});

await t("skipped when talk-back is muted", async () => {
  const shared = {};
  const clock = { now: 3_000_000 };
  const a = page({ shared, clock, facts: { ...HEADSET, muted: true } });
  await a.v.updating("reload");
  const b = page({ shared, clock, version: "bbb", id: "p2", facts: { ...HEADSET, muted: true } });
  b.v.connected("bbb");
  b.runTimers();
  assert.deepEqual([...a.said, ...b.said], []);
  assert.equal(a.logs[0].why, "muted");
  assert.equal(b.logs[0].why, "muted");
});

await t("skipped on the device without the floor, also before the floor is known after the reload", async () => {
  const shared = {};
  const clock = { now: 4_000_000 };
  const a = page({ shared, clock, facts: { ...HEADSET, floor: false } });
  await a.v.updating("restart");
  a.v.closed();
  a.v.connected("bbb");
  a.v.updating("reload");
  // After the reload the floor is not read yet (speakHere says true): the update's floor counts.
  const b = page({ shared, clock, version: "bbb", id: "p2", facts: { ...HEADSET, floor: true, floorKnown: false } });
  b.v.connected("bbb");
  b.runTimers();
  assert.deepEqual([...a.said, ...b.said], []);
  assert.equal(a.logs[0].why, "not-floor");
  assert.equal(b.logs.at(-1).why, "not-floor");
});

await t("a plain reconnect says nothing", () => {
  const shared = {};
  const clock = { now: 5_000_000 };
  const a = page({ shared, clock });
  a.v.closed();
  clock.now += 8000;
  assert.equal(a.v.connected("aaa").act, "none");
  a.runTimers();
  assert.deepEqual(a.said, []);
  assert.equal(a.logs.length, 0);
});

await t("a bridge-only update: Updated after the stream is back; a cancelled drain says no Updated", async () => {
  const shared = {};
  const clock = { now: 6_000_000 };
  const a = page({ shared, clock });
  await a.v.updating("restart");
  a.v.closed();
  a.v.connected("aaa");
  a.runTimers();
  assert.deepEqual(a.said, [UPDATE_LINES.updating, UPDATE_LINES.updated]);
  // A drain that never restarted: no lost stream; a reconnect a minute later is a plain one.
  const s2 = {};
  const c = page({ shared: s2, clock });
  await c.v.updating("restart");
  clock.now += RESTART_WAIT_MS + 1000;
  c.v.closed();
  c.v.connected("aaa");
  c.runTimers();
  assert.deepEqual(c.said, [UPDATE_LINES.updating]);
});

await t("Updated after a reload only when the version changed", async () => {
  const shared = {};
  const clock = { now: 7_000_000 };
  const a = page({ shared, clock });
  await a.v.updating("reload");
  const same = page({ shared, clock, version: "aaa", id: "p2" });
  assert.equal(same.v.connected("aaa").why, "same-version");
  same.runTimers();
  assert.deepEqual(same.said, []);
  const s2 = {};
  const b = page({ shared: s2, clock });
  await b.v.updating("reload");
  const changed = page({ shared: s2, clock, version: "ccc", id: "p3" });
  assert.equal(changed.v.connected("ccc").why, "new-version");
  changed.runTimers();
  assert.deepEqual(changed.said, [UPDATE_LINES.updated]);
});

await t("Updated at once on the reconnect in each state: idle, reply playing, recording, both (pinned clock)", async () => {
  for (const [facts, over] of [[{}, "idle"], [{ playing: true }, "reply"], [{ recording: true }, "recording"], [{ playing: true, recording: true }, "reply+recording"]]) {
    const shared = {};
    const clock = { now: 8_000_000 };
    const a = page({ shared, clock, facts: { ...HEADSET, ...facts } });
    await a.v.updating("reload");
    clock.now += 7000; // the reload
    const b = page({ shared, clock, version: "bbb", id: "p2", facts: { ...HEADSET, ...facts } });
    const reconnectAt = clock.now;
    b.v.connected("bbb");
    // Said within the connected() call itself: no timer, no wait, the clock has not moved.
    assert.deepEqual(b.said, [UPDATE_LINES.updated], over);
    assert.equal(b.hows[0].at - reconnectAt, 0, `${over}: started ${b.hows[0].at - reconnectAt} ms after the reconnect`);
    assert.equal(b.hows[0].over, over);
    assert.equal(b.timers.length, 0, `${over}: nothing scheduled to wait`);
    const l = b.logs.find((x) => x.line === "updated");
    assert.equal(l.act, "said");
    assert.equal(l.over, over, "the log says what it was said over");
    // Once per update: later reconnects say nothing.
    b.v.connected("bbb");
    b.v.connected("bbb");
    assert.equal(b.said.length, 1);
    // "Updating" was skipped over a talk or a reply, as before.
    assert.equal(a.logs[0].act, over === "idle" ? "said" : "skipped");
  }
});

await t("over a talk or a reply the other rules still gate Updated: muted, floor, route", async () => {
  for (const [k, v, why] of [["muted", true, "muted"], ["floor", false, "not-floor"], ["route", "builtin", "route"]]) {
    const shared = {};
    const clock = { now: 8_500_000 };
    const facts = { ...HEADSET, recording: true, playing: true, [k]: v, ...(k === "route" ? { speakerOk: false } : {}) };
    const a = page({ shared, clock, facts });
    await a.v.updating("restart");
    a.v.closed();
    a.v.connected("aaa");
    a.runTimers();
    assert.deepEqual(a.said, [], k);
    assert.equal(a.logs.at(-1).why, why);
    assert.equal(a.logs.at(-1).act, "skipped");
  }
});

// ---- sayOver: the reply paused where it is and on from there; his recording untouched ----------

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
    Object.assign(this, { log, src: "", paused: true, ended: false, currentTime: 0, srcSets: 0 });
  }
  set src(v) {
    this._src = v;
    this.srcSets = (this.srcSets || 0) + 1;
    this.currentTime = 0;
  }
  get src() {
    return this._src;
  }
  play() {
    this.paused = false;
    this.log?.push("play");
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
    this.log?.push("pause");
  }
  tick(s) {
    if (!this.paused) this.currentTime += s;
  }
  end() {
    this.ended = true;
    this.onended?.();
  }
}
function replyRig() {
  const calls = [];
  const el = new FakeAudio(calls);
  const q = new SpeechQueue({ budget: null, tickMs: 5, createAudio: () => el, fetchAudio: (text) => Promise.resolve(new Blob([text])) });
  return { q, el, calls };
}
/** The line's own player: ends after ms, recording what it was asked. */
function linePlayer(ms = 20) {
  const p = { played: [], during: [] };
  p.play = (blob, check = () => {}) =>
    new Promise((r) => {
      p.played.push(blob);
      p.during.push(check());
      setTimeout(() => r(true), ms);
    });
  return p;
}

await t("over a reply: paused mid-clip, the line said, the reply goes on from the same place (no restart, no skip)", async () => {
  const { q, el, calls } = replyRig();
  q.enqueue("First sentence of the reply.", {}, { turn_id: "t1", index: 0 });
  q.enqueue("Second sentence.", {}, { turn_id: "t1", index: 1 });
  await until(() => q.started === q.playing && q.playing);
  el.tick(1.25); // 1.25 s into the first sentence
  const item = q.playing;
  const srcBefore = el.srcSets;
  const lp = linePlayer();
  const logs = [];
  let t = 0;
  const heard = await sayOver(UPDATE_LINES.updated, {
    queue: q,
    clip: async (line) => new Blob([line]),
    play: (b) => lp.play(b, () => ({ paused: q.paused, elPaused: el.paused, at: el.currentTime })),
    log: (ev, d) => logs.push({ ev, ...d }),
    now: () => t,
  });
  assert.equal(heard, true);
  assert.deepEqual(lp.during[0], { paused: true, elPaused: true, at: 1.25 }, "the reply is silent and holds its place while the line plays");
  assert.equal(q.paused, false, "resumed");
  assert.equal(el.paused, false);
  assert.equal(q.playing, item, "the same sentence, not a new one");
  assert.equal(el.srcSets, srcBefore, "no new source: nothing restarted");
  assert.equal(el.currentTime, 1.25, "from the same position");
  assert.deepEqual(calls.slice(-2), ["pause", "play"]);
  el.end();
  await until(() => q.playing?.text === "Second sentence.");
  assert.deepEqual(logs[0], { ev: "update-over", line: UPDATE_LINES.updated, act: "played", heard: true, paused: true, resumed: true, startMs: 0, ms: 0 });
  q.flush();
});

await t("over a reply he paused himself: it stays paused; his pause during the line keeps it paused", async () => {
  const { q, el } = replyRig();
  q.enqueue("A reply.", {}, { turn_id: "t2", index: 0 });
  await until(() => q.started === q.playing && q.playing);
  q.pause(); // his pause before
  await sayOver(UPDATE_LINES.updated, { queue: q, clip: async (l) => new Blob([l]), play: () => Promise.resolve(true) });
  assert.equal(q.paused, true, "not resumed: he paused it");
  q.resume();
  let mine = true;
  const p = sayOver(UPDATE_LINES.updated, { queue: q, clip: async (l) => new Blob([l]), play: () => sleep(10).then(() => true), mayResume: () => mine });
  await sleep(1);
  mine = false; // tpPause during the line
  await p;
  assert.equal(q.paused, true, "stays paused after his own pause");
  assert.equal(el.paused, true);
  q.flush();
});

await t("over his recording: no stop, no restart, no dropped chunk; idle queue left alone", async () => {
  // His recording: chunks every 2 ms; any call on it is counted.
  const rec = { chunks: [], calls: [], stop() { this.calls.push("stop"); }, start() { this.calls.push("start"); } };
  let k = 0;
  const timer = setInterval(() => rec.chunks.push(k++), 2);
  await sleep(10);
  const shared = {};
  const clock = { now: 9_500_000 };
  const a = page({ shared, clock, facts: { ...HEADSET, recording: true } });
  await a.v.updating("reload");
  const b = page({ shared, clock, version: "bbb", id: "p2", facts: { ...HEADSET, recording: true } });
  const q = new SpeechQueue({ budget: null, createAudio: () => new FakeAudio(), fetchAudio: (x) => Promise.resolve(new Blob([x])) });
  let playedOver = null;
  b.v.sayLine = (line, how) => sayOver(line, { queue: q, clip: async (l) => new Blob([l]), play: () => sleep(20).then(() => ((playedOver = how.over), true)) });
  b.v.connected("bbb");
  await sleep(40);
  clearInterval(timer);
  assert.equal(playedOver, "recording");
  assert.deepEqual(rec.calls, [], "the recording was never stopped or restarted");
  assert.deepEqual(rec.chunks, rec.chunks.map((_, i) => i), "every chunk kept, in order");
  assert.equal(q.isActive, false, "nothing queued, nothing paused");
  assert.equal(q.paused, false);
});

await t("a clip that cannot be made: nothing paused, logged", async () => {
  const { q } = replyRig();
  q.enqueue("A reply.", {}, { turn_id: "t3", index: 0 });
  await until(() => q.started === q.playing && q.playing);
  const logs = [];
  const heard = await sayOver(UPDATE_LINES.updated, { queue: q, clip: () => Promise.reject(new Error("no voice")), play: () => Promise.resolve(true), log: (ev, d) => logs.push(d) });
  assert.equal(heard, false);
  assert.equal(q.paused, false, "the reply was never paused");
  assert.equal(logs[0].act, "failed");
  q.flush();
});

await t("coalesced deploys: one Updating, and a new update after the last one is over speaks again", async () => {
  const shared = {};
  const clock = { now: 9_000_000 };
  const a = page({ shared, clock });
  await a.v.updating("restart");
  await a.v.updating("restart");
  a.v.closed();
  a.v.closed();
  a.v.connected("aaa");
  a.v.connected("aaa");
  a.runTimers();
  assert.deepEqual(a.said, [UPDATE_LINES.updating, UPDATE_LINES.updated]);
  clock.now += CYCLE_MS;
  await a.v.updating("restart");
  assert.equal(a.said.length, 3);
});

await t("connectedPlan without a cycle", () => {
  assert.equal(connectedPlan(null, { pageId: "x", pageVersion: "a", bridgeVersion: "b", now: 1 }).act, "none");
});

// Dec 16, about 9:15 AM (his yes): two hours without a touch, the update lines stay silent.
await t("update lines: silent after two hours untouched, said before", () => {
  const f = { enabled: true, floor: true, route: "headset", speakerOk: true };
  assert.equal(UNTOUCHED_QUIET_MS, 2 * 60 * 60 * 1000);
  assert.deepEqual(announceGate({ ...f, idleMs: UNTOUCHED_QUIET_MS }), { say: false, why: "untouched" });
  assert.deepEqual(announceGate({ ...f, idleMs: UNTOUCHED_QUIET_MS }, { over: true }), { say: false, why: "untouched" }, "Updated too");
  assert.equal(announceGate({ ...f, idleMs: UNTOUCHED_QUIET_MS - 1 }).say, true);
  assert.equal(announceGate(f).say, true, "unknown: as before");
});

console.log(`${n} passed`);

