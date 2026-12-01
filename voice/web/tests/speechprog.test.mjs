import assert from "node:assert/strict";
import { SpeechProgress, ringProgress, CHARS_PER_SEC } from "../speechprog.js";

const near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) < e, `${a} vs ${b}`);
const p = new SpeechProgress().begin([100, 100, 200], true);
assert.equal(p.value, 0);

// Boundaries and audio interpolation: sentence 0 half done = 100*0.5 / 400.
p.clipStart(0, 0);
near(p.update(100, { currentTime: 1, duration: 2 }), 50 / 400);
near(p.update(200, { currentTime: 2, duration: 2 }), 100 / 400);
p.clipEnd(0, 300);
near(p.value, 0.25);
p.clipStart(1, 300);
near(p.update(400, { currentTime: 1, duration: 4 }), (100 + 25) / 400);

// Monotonic: a smaller reading never lowers it.
const before = p.value;
p.update(500, { currentTime: 0.1, duration: 4 });
assert.equal(p.value, before);

// Skip-next jumps forward to the later sentence.
p.clipStart(2, 600);
assert.ok(p.value >= 0.5 - 1e-9);
near(p.update(700, { currentTime: 0, duration: 5 }), 0.5);

// Stop holds, even while time passes and audio moves.
p.update(800, { currentTime: 2.5, duration: 5 });
const held = p.stop();
near(held, 0.75);
assert.equal(p.update(2000, { currentTime: 4, duration: 5 }), held);

// Ends at exactly 1 when the last sentence ends, never before.
p.clipStart(2, 3000);
assert.ok(p.update(3100, { currentTime: 4.99, duration: 5 }) < 1);
p.update(3200, { currentTime: 5, duration: 5 });
assert.equal(p.clipEnd(2, 3200), 1);
assert.equal(p.value, 1);

// Replay from the start resets for that playback.
p.begin([100, 100, 200], true);
assert.equal(p.value, 0);

// Estimate without audio info: integrates at the rate; a speed change bends it.
const e = new SpeechProgress().begin([CHARS_PER_SEC * 10], true); // 10 s sentence at 1x
e.clipStart(0, 0);
near(e.update(1000, null, 1), 0.1, 1e-6);
near(e.update(2000, null, 2), 0.3, 1e-6); // one second at 2x covers 2 s
near(e.update(3000, null, 0.5), 0.35, 1e-6); // half speed covers 0.5 s
assert.ok(e.update(60000, null, 2) <= 0.98); // an estimate never claims the end
assert.equal(e.clipEnd(0, 61000), 1);
// Paused: the estimate does not advance.
const q = new SpeechProgress().begin([150], true);
q.clipStart(0, 0);
q.update(1000, { paused: true }, 1);
assert.equal(q.value, 0);

// A reply still streaming holds under the cap, then completes when it ends.
const s = new SpeechProgress().begin([100], false);
s.clipStart(0, 0);
s.update(10, { currentTime: 1, duration: 1 }, 1);
assert.ok(s.value < 1 && s.value <= 0.97 + 1e-9);
s.clipEnd(0, 20);
assert.ok(s.value < 1);
s.setChars([100, 100], false);
s.clipStart(1, 30);
s.update(40, { currentTime: 1, duration: 1 });
s.setChars([100, 100], true);
s.clipEnd(1, 50);
assert.equal(s.value, 1);

// Ring is the larger of dwell and speech, clamped.
assert.equal(ringProgress(0.2, 0.6), 0.6);
assert.equal(ringProgress(0.7, 0.1), 0.7);
assert.equal(ringProgress(2, 0), 1);
console.log("speechprog ok");
