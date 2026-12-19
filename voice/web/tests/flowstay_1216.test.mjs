// flowstay_1216.test.mjs: Flow keeps him with the agent he just spoke to (Dec 16, about 1:10 PM, H-068,
// L-299): the reply may begin within STAY_WAIT_MS, then STAY_QUIET_MS of quiet before he is moved on
// (Dec 17: shortened to 8 s and 2 s, "split the difference").
// The Lightning round keeps its instant move after a send.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stayAfterSend, stayGate, STAY_WAIT_MS, STAY_QUIET_MS, BELL_QUIET_MS, MOVE_BEAT_MS } from "../flow.js";
import { decide } from "../rapidfire.js";
import { ackMovePending } from "../acksilent.js";

const T = 1_800_000_000_000;
const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");

// The round's facts a moment after his send at A, with B ready (or nobody).
const facts = (over = {}) => ({ on: true, visible: true, here: true, committed: true, settled: true, activeId: "A", queue: [{ sid: "B" }], visit: { sid: "A", by: "free", sentAt: T, answeredAt: T + 500 }, now: T + 100, ...over });
// Ticks of Flow's hold: [time, facts] in order; returns each tick's gated decision.
function run(ticks, { queue = [{ sid: "B" }] } = {}) {
  let st = null;
  return ticks.map(([t, f = {}]) => {
    const h = stayAfterSend(st, { sid: "A", sentAt: T, ...f }, t);
    st = h.st;
    const d = decide(facts({ committed: t - T < 1500, queue, now: t, playing: f.replying ? { kind: "reply" } : null }));
    return { t: t - T, h, d: stayGate(d, h) };
  });
}

test("the two constants (Dec 17, split the difference): 8 s for the reply to begin, 2 s of quiet after it", () => {
  assert.equal(STAY_WAIT_MS, 8 * 1000);
  assert.equal(STAY_QUIET_MS, 2 * 1000);
});

test("1. after his send in Flow he stays with the agent he just spoke to", () => {
  const [a, b] = run([[T + 100], [T + 5000]]);
  assert.deepEqual([a.d.act, a.d.why, a.d.to], ["stay", "flow-wait", "B"]);
  assert.deepEqual([b.d.act, b.d.why], ["stay", "flow-wait"]);
});

test("2. a reply beginning at 7 s is heard there, then 2 s of quiet, then he is moved on", () => {
  const end = T + 30000;
  const r = run([
    [T + 100],
    [T + 7000, { replyAt: T + 7000, replying: true }],
    [T + 25000, { replyAt: T + 24000, replying: true }],
    [end, { replyAt: T + 24000, lastEnd: end }],
    [end + STAY_QUIET_MS - 1, { replyAt: T + 24000, lastEnd: end }],
    [end + STAY_QUIET_MS, { replyAt: T + 24000, lastEnd: end }],
  ]);
  assert.deepEqual(r.map((x) => x.d.act === "move" ? `move:${x.d.to}` : x.h.hold ? x.h.why : x.d.why), ["flow-wait", "flow-hearing", "flow-hearing", "flow-quiet", "flow-quiet", "move:B"]);
  assert.ok(STAY_QUIET_MS > MOVE_BEAT_MS); // the existing beat has long passed when the window ends
});

test("2. he starts talking, holds, types or touches in the quiet window: he stays until his next send", () => {
  const end = T + 8000;
  for (const act of [{ his: true }, { touchAt: end + 1000 }]) {
    const r = run([
      [T + 3000, { replyAt: T + 3000, replying: true }],
      [end, { replyAt: T + 3000, lastEnd: end }],
      [end + 1000, { replyAt: T + 3000, lastEnd: end, ...act }],
      [end + 60000, { replyAt: T + 3000, lastEnd: end, touchAt: act.touchAt }],
    ]);
    assert.ok(r.every((x) => x.d.act === "stay"));
    assert.deepEqual(r.map((x) => x.h.why), ["flow-hearing", "flow-quiet", "flow-stay", "flow-stay"]);
  }
  // His next send starts the rule again: wait, hear, quiet, move.
  let h = stayAfterSend({ sid: "A", sentAt: T, beganAt: T + 3000, engaged: true }, { sid: "A", sentAt: T + 70000 }, T + 70100);
  assert.deepEqual([h.hold, h.why, h.st.engaged], [true, "flow-wait", false]);
  // The touch of his own Send (before the reply began) is not a touch in the window.
  h = stayAfterSend(null, { sid: "A", sentAt: T, replyAt: T + 2000, touchAt: T - 50 }, T + 2000);
  h = stayAfterSend(h.st, { sid: "A", sentAt: T, replyAt: T + 2000, lastEnd: T + 4000, touchAt: T - 50 }, T + 9000);
  assert.deepEqual([h.hold, h.why], [false, "flow-heard"]);
});

test("3. no reply by 8 s with another agent ready: moved on; a later reply is too late to keep him", () => {
  const r = run([[T + 100], [T + STAY_WAIT_MS - 1], [T + STAY_WAIT_MS]]);
  assert.deepEqual(r.map((x) => x.d.act === "move" ? `move:${x.d.to}` : x.h.hold ? x.h.why : x.d.why), ["flow-wait", "flow-wait", "move:B"]);
  // Once moved, the hold is about the agent he is on: nothing holds him at B, which he did not send to.
  const atB = stayAfterSend(r[2].h.st, { sid: "B", sentAt: 0 }, T + 21000);
  assert.deepEqual([atB.hold, atB.st], [false, null]);
});

test("4. nobody else ready: he simply stays, before and after the wait", () => {
  const r = run([[T + 100], [T + 25000], [T + 40000, { replyAt: T + 39000 }]], { queue: [] });
  assert.ok(r.every((x) => x.d.act === "stay"));
  // a reply that begins late while he stayed is heard the same way, then the quiet window
  const h = stayAfterSend(null, { sid: "A", sentAt: T, replyAt: T + 25000 }, T + 25000);
  assert.deepEqual([h.hold, h.why], [true, "flow-quiet"]);
});

test("5. only moves are gated: a stay passes unchanged, and nothing holds without a send", () => {
  const d = { act: "stay", why: "talking" };
  assert.equal(stayGate(d, { hold: true, why: "flow-wait" }), d);
  const m = { act: "move", to: "B" };
  assert.equal(stayGate(m, { hold: false }), m);
  assert.deepEqual(stayAfterSend(null, { sid: "A", sentAt: 0 }, T), { st: null, hold: false, why: "no-send" });
  // skip and next move him directly (not through the round's tick), so the gate never sees them; it sits behind inFlow()
  assert.match(app, /if \(inFlow\(\)\) d = flowStayGated\(d, f\);/);
});

test("a bare acknowledgement from that agent is its reply: spoken while he stays, then the quiet window", () => {
  // shown but not played (nothing queued): its text on the stream begins the reply
  let h = stayAfterSend(null, { sid: "A", sentAt: T, replyAt: T + 1500 }, T + 1500);
  assert.deepEqual([h.hold, h.why], [true, "flow-quiet"]);
  h = stayAfterSend(h.st, { sid: "A", sentAt: T, replyAt: T + 1500 }, T + 1500 + STAY_QUIET_MS);
  assert.deepEqual([h.hold, h.why], [false, "flow-heard"]);
  // While Flow keeps him there, nobody is "about to take him": the acknowledgement is spoken.
  assert.match(app, /!state\.rapid\?\.round && !flowStaysHere\(\) \? rapidNextQueue\(\)/);
  assert.equal(ackMovePending({ flow: true, face: "flow", othersReady: false }), false);
  assert.equal(ackMovePending({ round: true }), true); // the Lightning round: still silent, he is moved at once
});

test("Lightning round unchanged: his send moves him at once, and the gate is never applied there", () => {
  const d = decide(facts());
  assert.deepEqual(d, { act: "move", to: "B" });
  // inFlow() is false while a Lightning round runs
  assert.match(app, /function inFlow\(\) \{\n  return Boolean\(state\.rapid\?\.on && !state\.rapid\.round\);/);
});

test("the Flow bell never fights the move: it needs a minute of silence, the hold ends well before", () => {
  assert.ok(STAY_WAIT_MS < BELL_QUIET_MS && STAY_QUIET_MS < BELL_QUIET_MS);
});

// A reply he did not send for (one waiting when he arrived) has no send to hold on, and the
// fully idle carry moved him after only the 1 s beat. Now every move of Flow's tick waits STAY_QUIET_MS
// after any playback end; the Lightning round keeps the beat.
import { carry, quietHolds, beatHolds } from "../flow.js";
test("Dec 17: no instant jump when a reply he did not send for ends in Flow", () => {
  const end = T + 30000;
  // the reproduction: no send here, so the stay never holds ...
  assert.deepEqual(stayAfterSend(null, { sid: "A", sentAt: 0 }, end + 1100).hold, false);
  // ... fully idle once the reply ended: the carry goes at once, and the old beat let it through after 1 s
  const c = carry(null, { to: "B", idle: true }, end + 1100);
  assert.equal(c.go, true);
  assert.equal(beatHolds(end, end + 1100), false);
  // the fix: the quiet gap after any playback end holds it, then lets it go
  assert.equal(quietHolds(end, end + 1), true);
  assert.equal(quietHolds(end, end + 1100), true);
  assert.equal(quietHolds(end, end + STAY_QUIET_MS - 1), true);
  assert.equal(quietHolds(end, end + STAY_QUIET_MS), false);
  assert.equal(quietHolds(0, end), false); // nothing played since the page opened
  assert.match(app, /d\.act === "move" && inFlow\(\) && flowQuietHolds\(state\.lastPlaybackEnd \|\| 0, Date\.now\(\), flowTune\(\)\.quietMs\)\) d = \{ act: "stay", why: "flow-quiet-end"/);
});
