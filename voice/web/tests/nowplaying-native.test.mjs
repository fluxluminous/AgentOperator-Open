// Run: node web/tests/nowplaying-native.test.mjs
// System media controls through the shell (web/nowplaying-native.js, NowPlaying.swift,
// 2026-11-11): the switch, the reply state the card shows, the command mapping, the link's
// dedupe, and what the page says again after a pause, stop or next from Control Center while away.
import assert from "node:assert/strict";
import { NP_LINGER_MS, NativeNowPlaying, lingerOn, navResumeHeld, navRewinds, nowPlayingOn, remoteAction, replyState } from "../nowplaying-native.js";
import { BgVoiceLink, afterReturn } from "../bgvoice.js";

let passed = 0;
const test = async (n, f) => {
  await f();
  passed++;
  console.log("ok", n);
};

await test("switch: on by default; off by localStorage or ?nowplaying=0; throwing storage is on", () => {
  assert.equal(nowPlayingOn(() => null, ""), true);
  assert.equal(nowPlayingOn((k) => (k === "fleetvoice.nowPlaying" ? "off" : null), ""), false);
  assert.equal(nowPlayingOn(() => null, "?a=1&nowplaying=0"), false);
  assert.equal(nowPlayingOn(() => { throw new Error("x"); }, ""), true);
});

await test("reply state: none with nothing queued or while the shell holds the turn", () => {
  assert.equal(replyState({ active: false, paused: false, armed: false }), "none");
  assert.equal(replyState({ active: true, paused: false, armed: false }), "playing");
  assert.equal(replyState({ active: true, paused: true, armed: false }), "paused");
  assert.equal(replyState({ active: true, paused: false, armed: true }), "none");
});

await test("commands: only the transport's acts", () => {
  for (const a of ["pause", "resume", "stop", "next", "previous"]) assert.equal(remoteAction(a), a);
  assert.equal(remoteAction("none"), null);
  assert.equal(remoteAction("seek"), null);
});

await test("nav pause: a nav resume is held while he records; nothing else is", () => {
  assert.equal(navResumeHeld({ by: "nav", act: "resume", recording: true }), true);
  assert.equal(navResumeHeld({ by: "nav", act: "resume", recording: false }), false);
  assert.equal(navResumeHeld({ by: "nav", act: "pause", recording: true }), false);
  assert.equal(navResumeHeld({ by: undefined, act: "resume", recording: true }), false);
  assert.equal(navResumeHeld({ by: "", act: "resume", recording: true }), false);
});

await test("nav pause: only a nav resume starts the sentence again; every other resume keeps the spot", () => {
  assert.equal(navRewinds({ by: "nav", act: "resume" }), true);
  assert.equal(navRewinds({ by: "nav", act: "pause" }), false);
  assert.equal(navRewinds({ by: undefined, act: "resume" }), false);
  assert.equal(navRewinds({ by: "", act: "resume" }), false);
});

await test("link: configure sends the switch; update is deduplicated; remote listener wired", async () => {
  const calls = [];
  let listener = null;
  const plugin = {
    configure: (x) => (calls.push(["configure", x]), Promise.resolve({ enabled: x.on })),
    update: (x) => (calls.push(["update", x]), Promise.resolve()),
    addListener: (ev, fn) => (listener = [ev, fn]),
  };
  const link = new NativeNowPlaying(plugin);
  await link.configure(false);
  link.update({ state: "playing", title: "Operator", player: "a3" });
  link.update({ state: "playing", title: "Operator", player: "a3" });
  link.update({ state: "paused", title: "Operator", player: "a3" });
  assert.deepEqual(calls.map((c) => c[0]), ["configure", "update", "update"]);
  assert.deepEqual(calls[0][1], { on: false });
  assert.deepEqual(calls[1][1], { state: "playing", title: "Operator", player: "a3", backend: "native", next: true, previous: true });
  // Nothing next (2026-11-12): the shell greys Next out on the lock screen.
  link.update({ state: "paused", title: "Operator", player: "a3", next: false, previous: true });
  assert.equal(calls.length, 4, "a change of next is sent");
  assert.deepEqual([calls[3][1].next, calls[3][1].previous], [false, true]);
  link.update({ state: "paused", title: "Operator", player: "a3", next: false, previous: true });
  assert.equal(calls.length, 4, "deduplicated");
  link.onRemote(() => {});
  assert.equal(listener[0], "remote");
});

const items = [{ text: "a", meta: { turn_id: "T", index: 0 } }, { text: "b", meta: { turn_id: "T", index: 1 } }];
const held = [{ text: "c", meta: { turn_id: "T", index: 2 } }, { text: "r", meta: { turn_id: "R", index: 0 } }];

await test("return after Stop away: nothing is said (the rest stays unheard)", () => {
  assert.deepEqual(afterReturn({ spoken: ["T:0"], items, held, stopped: true }), []);
});

await test("return after Next away: the skipped turn's rest is not said, the next turn is", () => {
  assert.deepEqual(afterReturn({ spoken: ["T:0"], items, held, skipped: ["T"] }).map((x) => x.text), ["r"]);
});

await test("return after Pause away: the rest, once, from the paused sentence (the caller holds it)", () => {
  assert.deepEqual(afterReturn({ spoken: ["T:0"], items, held }).map((x) => x.text), ["b", "c", "r"]);
});

await test("disarm passes paused / stopped / skipped through; older shells give none", async () => {
  const link = new BgVoiceLink({ plugin: { arm: () => Promise.resolve(), disarm: () => Promise.resolve({ spoken: ["T:0"], paused: true, skipped: ["X"] }) } });
  await link.arm({});
  const r = await link.disarm();
  assert.equal(r.paused, true);
  assert.equal(r.stopped, false);
  assert.deepEqual(r.skipped, ["X"]);
  const old = new BgVoiceLink({ plugin: { arm: () => Promise.resolve(), disarm: () => Promise.resolve({ spoken: [] }) } });
  await old.arm({});
  const o = await old.disarm();
  assert.equal(o.paused, false);
  assert.deepEqual(o.skipped, []);
});

// 2026-11-12 13:30: the card went 2 s after the page let go, and Play in Control Center opened
// Apple Music. After a reply ends the card stays paused a while, only while the page runs.
await test("linger: the card stays paused after a reply ends, then goes; never on a frozen page", () => {
  assert.equal(replyState({ active: false, paused: false, armed: false, linger: true }), "paused");
  assert.equal(replyState({ active: false, paused: false, armed: true, linger: true }), "none", "the shell's voice reports its own");
  assert.equal(replyState({ active: true, paused: false, armed: false, linger: true }), "playing");
  const t = 1000000;
  assert.equal(lingerOn({ until: t + NP_LINGER_MS, now: t + 1, awake: true }), true);
  assert.equal(lingerOn({ until: t + NP_LINGER_MS, now: t + NP_LINGER_MS, awake: true }), false);
  assert.equal(lingerOn({ until: t + NP_LINGER_MS, now: t + 1, awake: false }), false);
  assert.equal(lingerOn({ until: 0, now: t, awake: true }), false);
  assert.ok(NP_LINGER_MS >= 10000 && NP_LINGER_MS <= 120000);
});

console.log(`nowplaying-native: ${passed} passed`);
