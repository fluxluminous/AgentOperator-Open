// Run: node web/tests/sendcues.test.mjs
// The sending sound's schedule, on a fake clock (no audio is played).
import assert from "node:assert/strict";
import { SendSound, SEND_SCHEDULE, NEEDS_YOU, STILL_SENDING } from "../sendcues.js";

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

function rig(opts = {}) {
  const c = clock();
  const log = [];
  const s = new SendSound({
    tick: () => log.push(["tick", c.now()]),
    needsYou: (info) => log.push(["needs", c.now(), info.who, info.code]),
    onCap: (info) => log.push(["cap", c.now(), info.who, info.code]),
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, ...opts,
  });
  const of = (kind) => log.filter((x) => x[0] === kind);
  return { c, s, log, ticks: () => of("tick").map((x) => x[1]), needs: () => of("needs"), caps: () => of("cap") };
}

test("the sending sound has no voice at all (no say hook)", () => {
  const { s } = rig();
  assert.equal(s.say, undefined);
});

test("a fast delivery plays nothing", () => {
  const { c, s, log } = rig();
  s.start("m1", { who: "FitBot" });
  c.advance(350);
  s.stop("m1");
  c.advance(10000);
  assert.deepEqual(log, []);
});

test("one chime at 0.4 s, a second at 4.9 s, then one every 8 s from 13 s; nothing else", () => {
  const { c, s, ticks, log } = rig();
  s.start("m1", { who: "FitBot" });
  c.advance(30000);
  assert.deepEqual(ticks(), [400, 4900, 13000, 21000, 29000]);
  assert.equal(log.length, ticks().length);
});

test("a wait that needs him (menu) plays the needs-you cue once, at 5 s", () => {
  const { c, s, needs } = rig();
  s.start("m1", { who: "FitBot" });
  c.advance(800);
  s.update("m1", { code: "menu" });
  c.advance(60000);
  s.update("m1", { code: "menu" });
  assert.deepEqual(needs(), [["needs", 5000, "FitBot", "menu"]]);
});

test("a needs-you reason that comes after 5 s plays at once, still only once", () => {
  const { c, s, needs } = rig();
  s.start("m1", { who: "X" });
  c.advance(6000);
  s.update("m1", { code: "unsent_text" });
  s.update("m1", { code: "menu" });
  c.advance(1000);
  assert.deepEqual(needs(), [["needs", 6000, "X", "unsent_text"]]);
});

test("his own words typed but not taken yet are still sending: no needs-you bell (2026-11-19)", () => {
  const { c, s, needs } = rig();
  s.start("m1", { who: "OperatorLab" });
  c.advance(4000);
  s.update("m1", { code: "not_submitted" });
  c.advance(20000);
  s.update("m1", { code: "stuck" });
  c.advance(60000);
  assert.deepEqual(needs(), []);
  assert.ok(STILL_SENDING.has("not_submitted") && !NEEDS_YOU.has("not_submitted") && !NEEDS_YOU.has("stuck"));
});

test("a reason that clears before 5 s, or one that is not his (behind, link), plays no cue", () => {
  const a = rig();
  a.s.start("m1");
  a.c.advance(1000);
  a.s.update("m1", { code: "menu" });
  a.c.advance(1000);
  a.s.update("m1", { code: null });
  a.c.advance(20000);
  assert.deepEqual(a.needs(), []);
  const b = rig();
  b.s.start("m1");
  for (const code of ["behind", "retrying", "offline", "updating"]) b.s.update("m1", { code });
  b.c.advance(60000);
  assert.deepEqual(b.needs(), []);
});

test("the needs-you cue waits while it can't play, then plays once", () => {
  let ok = false;
  const { c, s, needs } = rig({ canNeed: () => ok });
  s.start("m1");
  s.update("m1", { code: "menu" });
  c.advance(9000);
  assert.deepEqual(needs(), []);
  ok = true;
  c.advance(20000);
  assert.deepEqual(needs().map((x) => x[1]), [13000]); // the next slow chime after it may play
});

test("ticking stops at 2 minutes, silently, then nothing", () => {
  const { c, s, ticks, caps, log } = rig();
  s.start("m1", { who: "X" });
  c.advance(10 * 60 * 1000);
  const t = ticks();
  assert.ok(t.every((x) => x < SEND_SCHEDULE.capMs));
  assert.equal(t[t.length - 1], 117000);
  assert.equal(t.length, 16); // 2 then 14 slow ones, never busy
  assert.deepEqual(caps().map((x) => x[1]), [120000]);
  assert.equal(log.filter((x) => x[0] !== "tick" && x[0] !== "cap").length, 0);
});

test("a normal voice send (delivered at 3.5 s) chimes exactly once", () => {
  const { c, s, ticks } = rig();
  s.start("m1");
  c.advance(3500);
  s.stop("m1");
  c.advance(20000);
  assert.deepEqual(ticks(), [400]);
});

test("delivered after a 10 s wait: the chimes stop at once", () => {
  const { c, s, ticks } = rig();
  s.start("m1");
  c.advance(10000);
  s.stop("m1");
  c.advance(60000);
  assert.deepEqual(ticks(), [400, 4900]);
});

test("two sends share one timeline; the sound ends with the last", () => {
  const { c, s, ticks } = rig();
  s.start("a");
  c.advance(1000);
  s.start("b");
  c.advance(1000);
  s.stop("a");
  c.advance(1500);
  s.stop("b");
  c.advance(5000);
  assert.deepEqual(ticks(), [400]);
});

test("the first chime waits for its turn (recording, a gap, speech) instead of being lost", () => {
  let ok = false;
  const { c, s, ticks } = rig({ canTick: () => ok });
  s.start("m1");
  c.advance(1000);
  ok = true;
  c.advance(15000);
  assert.deepEqual(ticks(), [1100, 4900, 13000]); // within 100 ms of its turn, then on schedule
});

test("past 5 s nothing waits: a chime that may not play is skipped, the schedule goes on", () => {
  let ok = false;
  const { c, s, ticks } = rig({ canTick: () => ok });
  s.start("m1");
  c.advance(6000);
  ok = true;
  c.advance(10000);
  assert.deepEqual(ticks(), [13000]);
});

test("a send that started earlier (release) keeps its start", () => {
  const { c, s, ticks } = rig();
  c.advance(1000);
  s.start("m1", { since: 0 }); // released at 0, the send call came 1 s later
  c.advance(1000);
  assert.deepEqual(ticks(), [1000]); // the 400 ms chime is already due: now, the next at 5.5 s
});

console.log(`${passed} passed`);
