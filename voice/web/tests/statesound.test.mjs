// Run: node web/tests/statesound.test.mjs
// One of three state sounds at a time (listening > sending > thinking), on a fake clock.
import assert from "node:assert/strict";
import { pickLoop, StateSound, STATE_TIMING, LOOPS } from "../statesound.js";
import { SendSound } from "../sendcues.js";

let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };

function clock() {
  let t = 0;
  let timers = [];
  let seq = 0;
  return {
    now: () => t,
    setTimer: (f, ms) => { const id = ++seq; timers.push({ id, at: t + ms, f }); return id; },
    clearTimer: (id) => { timers = timers.filter((x) => x.id !== id); },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift();
        t = next.at;
        next.f();
      }
      t = end;
    },
  };
}

/** A rig whose players keep the audible state as the real ones would: a stopped loop is
 * still sounding until its fade ends. `sounding()` lists what is audible right now. */
function rig() {
  const c = clock();
  const calls = [];
  const fadeEnd = {};
  const on = {};
  const players = {};
  for (const name of LOOPS) {
    players[name] = {
      start: () => { calls.push(["start", name, c.now()]); on[name] = true; },
      stop: (fadeMs) => { calls.push(["stop", name, c.now(), fadeMs]); on[name] = false; fadeEnd[name] = c.now() + fadeMs; },
    };
  }
  const s = new StateSound({ players, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
  const sounding = () => LOOPS.filter((n) => on[n] || (fadeEnd[n] || -1) > c.now());
  return { c, s, calls, sounding };
}

const base = { cuesOn: true, listenSound: true };

test("priority: listening > sending > thinking", () => {
  assert.equal(pickLoop({ ...base, thinking: true }), "thinking");
  assert.equal(pickLoop({ ...base, thinking: true, sending: true }), "sending");
  assert.equal(pickLoop({ ...base, thinking: true, sending: true, listening: true }), "listening");
  assert.equal(pickLoop({ ...base }), null);
});
test("a talk over a reply he paused plays the listening loop (2026-12-12)", () => {
  const base = { cuesOn: true, muted: false, listenSound: true };
  assert.equal(pickLoop({ ...base, speaking: true, paused: true, listening: true }), "listening");
  // still nothing over a reply that is sounding, and nothing else under a paused one
  assert.equal(pickLoop({ ...base, speaking: true, paused: false, listening: true }), null);
  assert.equal(pickLoop({ ...base, speaking: true, paused: true, thinking: true }), null);
  assert.equal(pickLoop({ ...base, speaking: true, paused: true, pressed: true }), null);
  assert.equal(pickLoop({ ...base, speaking: true, paused: true, listening: true, muted: true }), null);
  assert.equal(pickLoop({ ...base, speaking: true, paused: true, listening: true, listenSound: false }), null);
});


test("nothing while speaking, with cues off, or muted", () => {
  const all = { ...base, thinking: true, sending: true, listening: true };
  assert.equal(pickLoop({ ...all, speaking: true }), null);
  assert.equal(pickLoop({ ...all, cuesOn: false }), null);
  assert.equal(pickLoop({ ...all, muted: true }), null);
});

test("a press before capture is live silences the others and plays nothing", () => {
  assert.equal(pickLoop({ ...base, thinking: true, sending: true, pressed: true }), null);
  assert.equal(pickLoop({ ...base, thinking: true, pressed: true, listening: true }), "listening");
});

test("listening sound off: silence while listening, the others untouched", () => {
  assert.equal(pickLoop({ ...base, thinking: true, listening: true, listenSound: false }), null);
  assert.equal(pickLoop({ ...base, thinking: true, listenSound: false }), "thinking");
  assert.equal(pickLoop({ ...base, sending: true, listenSound: false }), "sending");
});

test("thinking starts at once when nothing played before", () => {
  const { s, calls } = rig();
  s.set({ ...base, thinking: true });
  assert.equal(s.current, "thinking");
  assert.deepEqual(calls, [["start", "thinking", 0]]);
});

test("a press stops thinking with the short fade; listening only once capture is live", () => {
  const { c, s, calls, sounding } = rig();
  s.set({ ...base, thinking: true });
  c.advance(5000);
  s.set({ pressed: true });
  assert.equal(s.current, null);
  assert.deepEqual(calls.at(-1), ["stop", "thinking", 5000, STATE_TIMING.fadeMs]);
  assert.ok(STATE_TIMING.fadeMs <= 150);
  c.advance(150);
  assert.deepEqual(sounding(), []); // gone within 150 ms, nothing else yet
  s.set({ listening: true }); // capture live, it is a hold
  assert.equal(s.current, "listening");
  assert.deepEqual(calls.at(-1), ["start", "listening", 5150]);
});

test("listening over thinking: no overlap, the higher one waits only for the fade", () => {
  const { c, s, sounding } = rig();
  s.set({ ...base, thinking: true });
  c.advance(1000);
  s.set({ listening: true });
  assert.equal(s.current, null);
  assert.deepEqual(sounding(), ["thinking"]); // fading out
  c.advance(STATE_TIMING.fadeMs);
  assert.equal(s.current, "listening");
  assert.deepEqual(sounding(), ["listening"]);
});

test("release: sending takes over after the gap; delivered: thinking comes back after the gap", () => {
  const { c, s, calls } = rig();
  s.set({ ...base, thinking: true, pressed: true, listening: true });
  assert.equal(s.current, "listening");
  c.advance(3000);
  s.set({ pressed: false, listening: false, sending: true });
  assert.equal(s.current, null);
  c.advance(STATE_TIMING.gapMs - 1);
  assert.equal(s.current, null);
  c.advance(1);
  assert.equal(s.current, "sending");
  c.advance(2000);
  s.set({ sending: false }); // delivered, the agent still thinking
  assert.equal(s.current, null);
  c.advance(STATE_TIMING.gapMs);
  assert.equal(s.current, "thinking");
  assert.deepEqual(calls.map((x) => x.slice(0, 2)), [["start", "listening"], ["stop", "listening"], ["start", "sending"], ["stop", "sending"], ["start", "thinking"]]);
});

test("a send held 10 s: the ting-ting at 0.4 s (not lost to the gap) and 4.9 s, none after delivered", () => {
  const { c, s, calls, sounding } = rig();
  const chimes = [];
  const inputs = { ...base, thinking: true };
  const send = new SendSound({
    tick: () => chimes.push({ t: c.now(), with: sounding() }),
    canTick: () => (s.set({ ...inputs, sending: send.due }), s.playing("sending")),
    onChange: () => s.set({ ...inputs, sending: send.due }),
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
  });
  s.set({ ...inputs, pressed: true, listening: true });
  c.advance(3000);
  Object.assign(inputs, { pressed: false, listening: false });
  s.set(inputs); // release: the listening tone fades
  const t0 = c.now();
  send.start("m1"); // the same moment: the first chime and the end of the gap coincide
  c.advance(10000);
  assert.deepEqual(chimes.map((x) => x.t - t0), [400, 4900]);
  assert.ok(chimes.every((x) => x.with.length === 1 && x.with[0] === "sending")); // alone: no tone, no pad
  send.stop("m1"); // delivered
  c.advance(30000);
  assert.equal(chimes.length, 2);
  assert.equal(s.current, "thinking"); // the pad is back
  assert.ok(!calls.some(([ev, name, t]) => ev === "start" && name === "thinking" && t < t0 + 10000));
});

test("a state that flickers back inside the gap does not restart twice", () => {
  const { c, s, calls } = rig();
  s.set({ ...base, thinking: true });
  s.set({ speaking: true });
  c.advance(100);
  s.set({ speaking: false });
  c.advance(100);
  s.set({ speaking: true });
  c.advance(1000);
  s.set({ speaking: false });
  c.advance(STATE_TIMING.gapMs);
  assert.equal(calls.filter((x) => x[0] === "start").length, 2);
  assert.equal(s.current, "thinking");
});

test("a spoken reply stops thinking with the long fade, resumes after it", () => {
  const { c, s, calls } = rig();
  s.set({ ...base, thinking: true });
  s.set({ speaking: true });
  assert.deepEqual(calls.at(-1), ["stop", "thinking", 0, STATE_TIMING.endFadeMs]);
  c.advance(4000);
  s.set({ speaking: false });
  assert.equal(s.current, "thinking"); // the gap has long passed
});

test("idempotent: the same inputs again change nothing", () => {
  const { s, calls } = rig();
  for (let i = 0; i < 5; i++) s.set({ ...base, sending: true });
  assert.equal(calls.length, 1);
});

test("scripted 60 s: never two loops sounding at once", () => {
  const { c, s, sounding, calls } = rig();
  const script = [
    [0, { ...base, thinking: true }], [3000, { pressed: true }], [3250, { listening: true }], [6000, { pressed: false, listening: false, sending: true }],
    [6200, { pressed: true }], [6300, { pressed: false }], [7000, { sending: false }], [9000, { speaking: true }], [12000, { speaking: false }],
    [15000, { listening: true }], [15010, { listening: false }], [15020, { listening: true }], [20000, { listening: false, sending: true }],
    [21000, { muted: true }], [25000, { muted: false }], [30000, { sending: false, thinking: false }], [31000, { thinking: true }],
    [40000, { cuesOn: false }], [45000, { cuesOn: true }], [50000, { listening: true, listenSound: false }], [55000, { listening: false }],
  ];
  let maxAt = 0;
  for (let t = 0; t <= 60000; t += 5) {
    for (const [at, inp] of script) if (at === t) s.set(inp);
    assert.ok(sounding().length <= 1, `two at ${t}: ${sounding()}`);
    c.advance(5);
    maxAt = t;
  }
  assert.equal(maxAt, 60000);
  assert.ok(calls.filter((x) => x[0] === "start").length >= 8);
  assert.equal(s.current, "thinking");
});

console.log(`${passed} passed`);
