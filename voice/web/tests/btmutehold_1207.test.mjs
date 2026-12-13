// Run: node web/tests/btmutehold_1207.test.mjs
// Muted, a Bluetooth talk button's hold is the mute button's hold (Casey, 2026-12-07: [the owner's words, omitted]
//
//
// ).
// Part 1: mutehold.js down/up on a fake button (short times). Part 2: buttonmap.js onButton with
// a fake ButtonLink: a muted talk button drives ctx.muteHold and nothing else.
import assert from "node:assert/strict";
import { bindMuteHold } from "../mutehold.js";
import { mountButtonMap } from "../buttonmap.js";

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.log(`FAIL - ${name}\n    ${e?.message || e}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

globalThis.window ??= { addEventListener() {} };
globalThis.document = {
  visibilityState: "visible",
  addEventListener() {},
  createElement: () => ({ setAttribute() {}, className: "" }),
};
globalThis.localStorage = { _: {}, getItem(k) { return this._[k] ?? null; }, setItem(k, v) { this._[k] = String(v); } };

// ---------- part 1: the mute button's hold, driven by a Bluetooth press ----------
function fakeButton() {
  const on = new Map();
  return {
    dataset: {},
    style: { setProperty() {} },
    offsetWidth: 100,
    addEventListener: (t, f) => (on.get(t) || on.set(t, []).get(t)).push(f),
    querySelector: () => null,
    prepend() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100 }),
    setPointerCapture() {},
    matches: () => false,
    getAttribute: () => null,
    fire(type, props = {}) {
      const e = { type, pointerId: 1, isPrimary: true, pointerType: "touch", button: 0, clientX: 50, clientY: 50, preventDefault() {}, ...props };
      for (const f of on.get(type) || []) f(e);
    },
  };
}
const HOLD = 80;
const GRACE = 40;
function rig({ muted = true } = {}) {
  const btn = fakeButton();
  const s = { muted, sets: [], begins: [], ends: [], feel: [], logs: [] };
  const ctl = bindMuteHold(btn, {
    holdMs: HOLD,
    talkGraceMs: GRACE,
    isMuted: () => s.muted,
    setMuted: (on) => (s.sets.push(on), (s.muted = on)),
    feel: { start: () => s.feel.push("start"), stop: () => s.feel.push("stop"), done: () => s.feel.push("done") },
    talk: { begin: (p) => (s.begins.push(p), true), move() {}, end: (p) => s.ends.push(p.why) },
    log: (ev, d) => s.logs.push([ev, d]),
  });
  return { btn, s, ctl };
}

await test("muted, a Bluetooth hold to the threshold: the same bar and pulses, then it unmutes and the strong tap", async () => {
  const { btn, s, ctl } = rig();
  assert.equal(ctl.down("d1|ptt"), true);
  assert.equal(btn.dataset.holding, "on", "the bar grows");
  assert.deepEqual(s.feel, ["start"], "the pulses start at the down");
  await sleep(HOLD / 2);
  assert.deepEqual(s.sets, [], "nothing yet");
  await sleep(HOLD / 2 + 20);
  assert.deepEqual(s.sets, [false], "unmuted while still held, as the screen's hold");
  assert.deepEqual(s.feel, ["start", "done"]);
  assert.equal(btn.dataset.holding, "done");
  assert.ok(s.logs.some(([ev, d]) => ev === "mute-hold" && d.via === "button" && d.to === false));
  ctl.up("d1|ptt");
  assert.deepEqual(s.sets, [false], "the release changes nothing more");
});

await test("muted, a short Bluetooth press does nothing: the bar drains, the pulses stop, the hint shows", async () => {
  const { btn, s, ctl } = rig();
  ctl.down("d1|ptt");
  await sleep(HOLD / 2);
  ctl.up("d1|ptt");
  assert.equal(btn.dataset.holding, undefined, "drains");
  assert.deepEqual(s.feel, ["start", "stop"]);
  assert.equal(btn.dataset.hint, "true", "the same hint as a tap on the screen's button");
  await sleep(HOLD + 20);
  assert.deepEqual(s.sets, [], "never unmuted");
});

await test("held on past the unmute, a Bluetooth hold does not talk (the screen's does)", async () => {
  const { s, ctl } = rig();
  ctl.down("d1|ptt");
  await sleep(HOLD + GRACE * 3);
  assert.deepEqual(s.sets, [false]);
  assert.equal(s.begins.length, 0, "no talk");
  ctl.up("d1|ptt");
  assert.equal(s.ends.length, 0);
});

await test("not muted: a Bluetooth press never starts the hold (it never mutes)", () => {
  const { btn, s, ctl } = rig({ muted: false });
  assert.equal(ctl.down("d1|ptt"), false);
  assert.equal(btn.dataset.holding, undefined);
  assert.deepEqual(s.feel, []);
});

await test("a finger already on the button: the Bluetooth press does not start a second hold", () => {
  const { btn, ctl } = rig();
  btn.fire("pointerdown");
  assert.equal(ctl.down("d1|ptt"), false);
  ctl.up("d1|ptt"); // not its press: the finger's hold goes on
  assert.equal(btn.dataset.holding, "on");
});

await test("another press's up, or a lost link (cancel), never mistaken: a cancel drains with no hint", () => {
  const { btn, ctl } = rig();
  ctl.down("d1|ptt");
  ctl.up("d1|other");
  assert.equal(btn.dataset.holding, "on", "another button's up: still held");
  ctl.up("d1|ptt", { cancel: true });
  assert.equal(btn.dataset.holding, undefined);
  assert.equal(btn.dataset.hint, undefined, "a lost link is no tap: no hint");
});

// ---------- part 2: buttonmap.js routes a muted talk button to the mute hold ----------
function clock() {
  let t = 0;
  const q = [];
  return {
    now: () => t,
    timer: (fn, ms) => q.push({ at: t + Math.max(0, ms), fn }),
    until(to) {
      for (;;) {
        q.sort((a, b) => a.at - b.at);
        if (!q.length || q[0].at > to) break;
        const e = q.shift();
        t = Math.max(t, e.at);
        e.fn();
      }
      t = Math.max(t, to);
    },
  };
}
const BUTTONS = [{ key: "ptt", label: "Talk", main: true }, { key: "b2", label: "Two" }];
async function page({ muted = true, grammar = 2, withMute = true } = {}) {
  localStorage._ = {};
  const listeners = {};
  const P = {
    listeners,
    status: async () => ({ supported: true, multipress: { gapMs: 450, grammar, plan: 1 }, devices: [{ id: "d1", buttons: BUTTONS }] }),
    setMap: async () => {},
    setPins: async () => {},
    addListener: (n, fn) => (listeners[n] = fn),
  };
  const c = clock();
  const calls = [];
  const st = { muted };
  const ctx = {
    activeId: () => "a",
    sessions: () => [{ session_id: "a" }, { session_id: "op" }],
    nameOf: (s) => s,
    settingsCard: () => null,
    clog: (ev, d) => calls.push(["log", ev, d]),
    flash: (t) => calls.push(["flash", t]),
    pinnedAgents: () => [{ sid: "op", name: "Operator" }],
    agentInfo: (sid) => ({ sid, name: sid }),
    speech: () => "none",
    sounds: { down: (k) => calls.push(["sound-down", k]), up: (k, o) => calls.push(["sound-up", k]), nothing: () => calls.push(["thud"]) },
    ...(withMute ? { muteHold: { down: (id) => (calls.push(["mute-down", id]), st.muted), up: (id, o) => calls.push(["mute-up", id, o?.cancel || false]) } } : {}),
    actions: {
      talkBegin: () => calls.push(["begin"]),
      talkEnd: () => calls.push(["end"]),
      talkCancel: () => calls.push(["drop"]),
      select: (o) => calls.push(["select", o]),
      pauseSpeech: () => calls.push(["pause"]),
      resumeSpeech: () => calls.push(["resume"]),
      playTop: () => (calls.push(["playTop"]), true),
      stop: () => calls.push(["stop"]),
    },
  };
  const bm = mountButtonMap(ctx, P, { now: c.now, timer: c.timer });
  await bm.refresh();
  const ev = (phase, t, button = "ptt") => {
    c.until(t);
    listeners.button({ device: "d1", button, phase, t });
  };
  const did = (k) => calls.filter((x) => x[0] === k);
  return { c, calls, ev, listeners, st, did };
}

for (const grammar of [1, 2]) {
  await test(`grammar ${grammar}: muted, the talk button's hold is the mute hold alone (no talk, no sound, no tap rule)`, async () => {
    const r = await page({ grammar });
    r.ev("down", 0);
    assert.deepEqual(r.did("mute-down"), [["mute-down", "d1|ptt"]]);
    r.ev("down", 100); // the device's repeated down: still one hold
    assert.equal(r.did("mute-down").length, 1);
    r.c.until(1500);
    r.ev("up", 1500);
    assert.deepEqual(r.did("mute-up"), [["mute-up", "d1|ptt", false]]);
    r.c.until(5000);
    assert.equal(r.did("begin").length, 0, "never talks");
    assert.equal(r.did("sound-down").length + r.did("sound-up").length + r.did("thud").length, 0, "no press or release sound");
    assert.equal(r.did("playTop").length + r.did("select").length, 0);
  });

  await test(`grammar ${grammar}: muted, a short press starts and ends the hold, and nothing else`, async () => {
    const r = await page({ grammar });
    r.ev("down", 0);
    r.ev("up", 390);
    if (grammar === 2) r.listeners.presses({ device: "d1", button: "ptt", n: 1, t: 840 }); // the app's count for that run
    r.c.until(3000);
    assert.equal(r.did("mute-down").length, 1);
    assert.equal(r.did("mute-up").length, 1);
    assert.equal(r.did("playTop").length + r.did("begin").length + r.did("thud").length, 0, "no single tap rule");
  });
}

await test("muted, the app's pick for a mute hold's run (two presses) is not applied", async () => {
  const r = await page();
  r.ev("down", 0);
  r.ev("up", 200);
  r.ev("down", 500);
  r.ev("up", 700);
  r.listeners.presses({ device: "d1", button: "ptt", n: 2, t: 1150 });
  r.listeners.select({ sid: "op", name: "Operator", n: 2 });
  assert.equal(r.did("select").length, 0);
  assert.equal(r.did("mute-down").length, 2, "each press its own hold");
});

await test("not muted: the talk button talks as before (the mute hold declines)", async () => {
  const r = await page({ muted: false });
  r.ev("down", 0);
  r.c.until(1200);
  assert.equal(r.did("mute-down").length, 1, "asked");
  assert.equal(r.did("begin").length, 1, "talks");
  r.ev("up", 1200);
  assert.equal(r.did("mute-up").length, 0);
  assert.equal(r.did("end").length, 1);
});

await test("muted: a side key keeps its own gestures (never the mute hold)", async () => {
  const r = await page();
  r.ev("down", 0, "b2");
  r.ev("up", 100, "b2");
  r.c.until(2000);
  assert.equal(r.did("mute-down").length, 0);
});

await test("a lost link mid-hold drains it as a cancel", async () => {
  const r = await page();
  r.ev("down", 0);
  r.listeners.linkLost({ device: "d1" });
  assert.deepEqual(r.did("mute-up"), [["mute-up", "d1|ptt", true]]);
  r.ev("up", 500); // a late up: already ended, nothing more
  assert.equal(r.did("mute-up").length, 1);
});

await test("an older page with no mute hold: the talk button runs as before", async () => {
  const r = await page({ withMute: false });
  r.ev("down", 0);
  r.c.until(1200);
  assert.equal(r.did("begin").length, 1);
});

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
