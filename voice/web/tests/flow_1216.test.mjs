// flow_1216.test.mjs: the Dec 16 batch for Flow and the round (H-068): the tap order (One always one
// tap from a mode, the Dec 16 fix), the dot, the next-agent face, the bell's minute of silence and its
// acknowledgement rule, the beat before a move.
import test from "node:test";
import assert from "node:assert/strict";
import { faceTap, mayResume, ONE_QUICK_MS, ROUND_PAUSE_MS, iconOf, ONE_D, ONE_OLD_D, nextAgentFace, bellQuiet, BELL_QUIET_MS, beatHolds, MOVE_BEAT_MS, bells } from "../flow.js";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));

const T = 1_800_000_000_000;

test("a tap in Flow or Lightning round always goes to One; in One a quick tap goes on, a later one goes back", () => {
  assert.equal(ONE_QUICK_MS, 3 * 1000);
  // in a mode, at any speed (no arrival known, just arrived, long rested): One, remembering the mode
  for (const st of [{ face: "flow" }, { face: "flow", arrivedAt: T }, { face: "flow", arrivedAt: T - 60000 }]) {
    const t = faceTap(st, T + 100);
    assert.deepEqual([t.to, t.home, t.arrivedAt], ["one", "flow", T + 100]);
  }
  let t = faceTap({ round: true, face: "flow", arrivedAt: T }, T + 100);
  assert.deepEqual([t.to, t.home], ["one", "lightning"]);
  t = faceTap({ face: "flow", settleAt: T }, T + 500); // a settling bolt, passed over
  assert.deepEqual([t.to, t.home, t.passed, t.settleAt], ["one", "lightning", true, 0]);
  // path 1: Flow, One, a quick tap: Lightning round (the bolt settles, nothing starts on the tap)
  t = faceTap({ face: "one", home: "flow", arrivedAt: T }, T + ONE_QUICK_MS - 1);
  assert.deepEqual([t.to, t.settleAt, t.resume], ["lightning", T + ONE_QUICK_MS - 1, false]);
  // path 2: a running round, One, a quick tap: Flow
  t = faceTap({ face: "one", home: "lightning", arrivedAt: T }, T + 1000);
  assert.deepEqual([t.to, t.resume], ["flow", false]);
  // path 3: after the window, back to the mode he came from; a round resumes
  t = faceTap({ face: "one", home: "flow", arrivedAt: T }, T + ONE_QUICK_MS);
  assert.deepEqual([t.to, t.resume], ["flow", false]);
  t = faceTap({ face: "one", home: "lightning", arrivedAt: T }, T + 60000);
  assert.deepEqual([t.to, t.resume, t.settleAt], ["lightning", true, 0]);
  // One with nothing known (app start, reload): Flow, quick or not
  assert.equal(faceTap({ face: "one" }, T).to, "flow");
  assert.equal(faceTap({ face: "one", arrivedAt: T }, T + 10).to, "flow");
  assert.equal(faceTap({ face: "one", home: "lightning" }, T).to, "lightning"); // arrival unknown: back home
});

test("from every state, any taps at any speed reach One within two taps", () => {
  const starts = [{ face: "flow" }, { face: "flow", arrivedAt: T }, { round: true, face: "flow" }, { round: true, face: "one" }, { face: "flow", settleAt: T }, { face: "one" }, { face: "one", home: "flow", arrivedAt: T }, { face: "one", home: "lightning", arrivedAt: T }, { face: "one", home: "lightning" }];
  const gaps = [0, 50, 400, 1000, 2999, 3000, 5000, 10000, 60000];
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  for (const s0 of starts) {
    for (let run = 0; run < 200; run++) {
      // the app's state, as flowFaceTapped keeps it (a resumed or settled round runs)
      let st = { ...s0 };
      let now = T;
      let sinceOne = st.face === "one" && !st.round && !st.settleAt ? 0 : null;
      for (let i = 0; i < 12; i++) {
        now += gaps[Math.floor(rnd() * gaps.length)];
        if (st.settleAt && now - st.settleAt >= 3000) st = { ...st, round: true, settleAt: 0 }; // rested on the bolt
        const t = faceTap(st, now);
        const round = t.to === "lightning" && t.resume;
        st = { round, face: t.to === "one" ? "one" : "flow", settleAt: t.to === "lightning" && !round ? t.settleAt || now : 0, arrivedAt: t.arrivedAt, home: t.home };
        if (t.to === "one") sinceOne = 0;
        else {
          sinceOne = sinceOne === null ? 1 : sinceOne + 1;
          assert.ok(sinceOne <= 1, `two taps without One from ${JSON.stringify(s0)}`);
        }
      }
    }
  }
});

test("a round he stepped aside from resumes within 30 minutes, then it is fresh", () => {
  assert.equal(ROUND_PAUSE_MS, 30 * 60 * 1000);
  assert.equal(mayResume(T, T + ROUND_PAUSE_MS - 1), true);
  assert.equal(mayResume(T, T + ROUND_PAUSE_MS), false);
  assert.equal(mayResume(0, T), false);
});

test("One is a single dot; the next-agent button shows the wave in Flow and the bolt in a round", () => {
  assert.equal(iconOf("one"), ONE_D);
  assert.notEqual(ONE_D, ONE_OLD_D);
  assert.match(ONE_D, /a3\.4 3\.4/); // a circle
  assert.equal(nextAgentFace({ round: false }), "flow");
  assert.equal(nextAgentFace({ round: true }), "lightning");
});

test("the bell waits for a full minute of silence on both sides; speech starts it over", () => {
  assert.equal(BELL_QUIET_MS, 60 * 1000);
  assert.equal(bellQuiet({ quietNow: false, lastSpeechAt: 0 }, T), false);
  assert.equal(bellQuiet({ quietNow: true, lastSpeechAt: T - 59999 }, T), false);
  assert.equal(bellQuiet({ quietNow: true, lastSpeechAt: T - BELL_QUIET_MS }, T), true);
  // held through the minute, then one ring
  const it = (sid, key) => ({ sid, key });
  let st = bells({}, [], "me");
  let lastSpeech = T;
  let rings = 0;
  for (let now = T; now <= T + 70000; now += 500) {
    if (now === T + 20000) lastSpeech = now; // the agent he is with speaks again: the minute starts over
    const b = bells(st, [it("a", "a:1")], "me", { busy: true, quiet: bellQuiet({ quietNow: true, lastSpeechAt: lastSpeech }, now) });
    st = b;
    if (b.ring.length) (rings++, assert.ok(now >= T + 20000 + BELL_QUIET_MS));
  }
  assert.equal(rings, 0); // 70 s in, only 50 s since the last speech
  const b = bells(st, [it("a", "a:1")], "me", { busy: true, quiet: bellQuiet({ quietNow: true, lastSpeechAt: lastSpeech }, T + 80000) });
  assert.deepEqual(b.ring, ["a"]);
});

test("a beat of about one second after an agent finishes before a move", () => {
  assert.equal(MOVE_BEAT_MS, 1000);
  assert.equal(beatHolds(T, T + 200), true);
  assert.equal(beatHolds(T, T + 999), true);
  assert.equal(beatHolds(T, T + 1000), false);
  assert.equal(beatHolds(0, T), false);
});

// Noon batch Dec 16 (H-068): One's next (its dot icon) moves to the next agent with something for him.
// Its own order (fully stopped first) went on Dec 17, 4:00 PM: One shares Flow's line (linemix_1217.test.mjs).
test("One's next: its own face", () => {
  assert.equal(nextAgentFace({ round: false, one: true }), "one");
  assert.equal(nextAgentFace({ round: true, one: true }), "lightning", "a Lightning round keeps the bolt");
});

test("One's next in the page: the dot icon, the tap goes on in One", () => {
  const app = readFileSync(join(here, "..", "app.js"), "utf8");
  assert.match(app, /agentOne: '<svg[^']*<circle cx="17\.6" cy="12" r="2\.6"\/><\/svg>'/);
  assert.match(app, /on\("\.tp-agent", \(\) => \(oneFaceOn\(\) \? oneNextGo\(\) :/);
  assert.match(app, /roundNext: state\.rapid\?\.on \? \(oneFaceOn\(\) \? Boolean\(oneNextTarget\(\{ quiet: true \}\)\)/);
});
