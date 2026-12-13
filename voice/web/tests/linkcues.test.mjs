// Run: node web/tests/linkcues.test.mjs
// When the dropped-link sounds play, on a fake clock (no audio is played). Casey, 2026-11-12:
// beeps "just playing" on blips and deploy restarts while he was not using the app.
import assert from "node:assert/strict";
import { LinkSound, LINK_SCHEDULE } from "../linkcues.js";

let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };

function clock() {
  let t = 1_000_000;
  let timers = [];
  let seq = 0;
  return {
    now: () => t,
    setTimer: (f, ms) => { const id = ++seq; timers.push({ id, at: t + ms, f }); return id; },
    clearTimer: (id) => { timers = timers.filter((x) => x.id !== id); },
    pending: () => timers.length,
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

function rig({ active = false, deploying = false, canPlay = true, ...opts } = {}) {
  const c = clock();
  const log = [];
  const st = { active, deploying, canPlay };
  const t0 = c.now();
  const s = new LinkSound({
    pulse: () => log.push(["lost", c.now() - t0]),
    back: () => log.push(["back", c.now() - t0]),
    failed: () => log.push(["failed", c.now() - t0]),
    active: () => st.active,
    deploying: () => st.deploying,
    canPlay: () => st.canPlay,
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, ...opts,
  });
  const of = (k) => log.filter((x) => x[0] === k).map((x) => x[1]);
  return { c, s, st, log, lost: () => of("lost"), backs: () => of("back"), fails: () => of("failed") };
}

test("a blip (5 s) while recording: no sound at all", () => {
  const { c, s, log } = rig({ active: true });
  s.set(true);
  c.advance(5000);
  s.set(false);
  c.advance(60000);
  assert.deepEqual(log, []);
  assert.equal(c.pending(), 0);
});

test("the 4:17 PM pattern (15 s, 5 s, 5 s drops) while idle: silent", () => {
  const { c, s, log } = rig();
  for (const ms of [15000, 5000, 5000]) {
    s.set(true);
    c.advance(ms);
    s.set(false);
    c.advance(7000);
  }
  assert.deepEqual(log, []);
});

test("a long outage while idle: silent, the whole way (no lost, no buzz, no connected)", () => {
  const { c, s, log } = rig();
  s.set(true);
  c.advance(10 * 60 * 1000);
  s.set(false);
  assert.deepEqual(log, []);
  assert.equal(c.pending(), 0);
});

test("a long outage while recording: lost once at 10 s, silent when it returns", () => {
  const { c, s, lost, backs, fails } = rig({ active: true });
  s.set(true);
  c.advance(45000);
  assert.equal(s.set(false), true); // lost had played (logged by the page), but no sound now
  assert.deepEqual(lost(), [LINK_SCHEDULE.lostAfterMs]); // once, not a pulse every few seconds
  // Casey, 2026-12-05: [the owner's words, omitted]
  assert.deepEqual(backs(), []);
  assert.deepEqual(fails(), []);
});

test("active within the last 60 s counts; longer ago does not", () => {
  const recent = rig({ active: true });
  recent.s.noteActive();
  recent.st.active = false;
  recent.c.advance(40000); // he stopped 40 s before the drop: at the 10 s mark it is 50 s
  recent.s.set(true);
  recent.c.advance(12000);
  assert.deepEqual(recent.lost(), [50000]);
  const old = rig();
  old.s.noteActive();
  old.c.advance(55000); // 65 s by the 10 s mark
  old.s.set(true);
  old.c.advance(30000);
  assert.deepEqual(old.log, []);
});

test("he becomes active during a drop: lost once on the next check, not before 10 s", () => {
  const { c, s, st, lost } = rig();
  s.set(true);
  c.advance(20000);
  st.active = true;
  c.advance(10000);
  assert.deepEqual(lost(), [22000]);
});

test("the setting moves the 10 s", () => {
  const { c, s, lost } = rig({ active: true });
  s.setLostAfter(25000);
  s.set(true);
  c.advance(20000);
  assert.deepEqual(lost(), []);
  c.advance(6000);
  assert.deepEqual(lost(), [25000]);
});

test("a deploy restart (the bridge said restarting): no sound, even while active and long", () => {
  const { c, s, log } = rig({ active: true, deploying: true });
  s.set(true);
  c.advance(3 * 60 * 1000);
  s.set(false);
  assert.deepEqual(log, []);
  const late = rig({ active: true }); // the restart notice is seen after the drop began
  late.s.set(true);
  late.c.advance(4000);
  late.st.deploying = true;
  late.c.advance(60000);
  late.s.set(false);
  assert.deepEqual(late.log, []);
});

test("gave up at 2 min: only when lost played and he is still (or just was) active", () => {
  const busy = rig({ active: true });
  busy.s.set(true);
  busy.c.advance(10 * 60 * 1000);
  assert.deepEqual(busy.fails(), [LINK_SCHEDULE.capMs]);
  assert.equal(busy.c.pending(), 0);
  const walked = rig({ active: true });
  walked.s.set(true);
  walked.c.advance(15000); // lost played
  walked.st.active = false; // then he put the phone down
  walked.c.advance(10 * 60 * 1000);
  assert.deepEqual(walked.lost(), [10000]);
  assert.deepEqual(walked.fails(), []);
});

test("never the same sound twice within 30 s", () => {
  const { c, s, lost, backs } = rig({ active: true });
  s.set(true);
  c.advance(11000); // lost at 10 s
  s.set(false); // back at 11 s: silent
  s.set(true);
  c.advance(12000); // 10 s into the second drop is 21 s: too soon for lost again
  assert.deepEqual(lost(), [10000]);
  c.advance(20000); // at 41 s the 30 s are up: lost plays (still down, still active)
  assert.deepEqual(lost(), [10000, 41000]); // first 2 s recheck past the 30 s
  s.set(false);
  assert.deepEqual(backs(), []); // coming back never sounds (2026-12-05)
});

test("connected only when lost played in this drop", () => {
  const { c, s, st, log } = rig({ active: true, canPlay: false });
  s.set(true);
  c.advance(30000); // lost could not play (another sound the whole time)
  st.canPlay = true;
  s.set(false);
  assert.deepEqual(log, []);
});

test("restart (back to the foreground): a fresh wait, so a quick reconnect after it is silent", () => {
  const { c, s, log } = rig({ active: true });
  s.set(true);
  c.advance(5000);
  s.restart();
  c.advance(8000);
  s.set(false);
  c.advance(5000);
  assert.deepEqual(log, []);
});

test("a drop said late (sustained evidence, 2026-11-19): lost still plays 10 s after it began, not 10 s after it was said", () => {
  const { c, s, lost } = rig({ active: true });
  c.advance(11000);
  s.set(true, c.now() - 11000); // the page said it 11 s into the drop
  c.advance(10);
  assert.deepEqual(lost(), [11000]);
});
test("since in the future or missing counts from now", () => {
  const { c, s, lost } = rig({ active: true });
  s.set(true, c.now() + 50000);
  c.advance(LINK_SCHEDULE.lostAfterMs - 100);
  assert.deepEqual(lost(), []);
  c.advance(200);
  assert.equal(lost().length, 1);
});

console.log(`${passed} passed`);
