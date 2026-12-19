// roundend.js: Lightning round caught up (H-046).
//   node --test web/tests/roundend.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROUND_END_SOUNDS, CHOICES, DEFAULT, SETTING, MAX_MS, SOFT_DB, renderRoundEndSound, choiceOf, cueName, roundEndPlan, playRoundEnd, roundEndState, leftWhy } from "../roundend.js";
import { LOUDNESS_DB, PEAK_CAP_DB, loudnessDb, peakDb, PALETTE, renderCue } from "../palette.js";
import { ROUND_SOUNDS, cueName as completeName } from "../roundsound.js";
import { SYNCED } from "../settings.js";

const web = new URL("..", import.meta.url);
const read = (p) => readFileSync(new URL(p, web), "utf8");

/** Energy share (dB) of lo..hi Hz: a plain DFT on Hann-windowed 512-sample blocks. */
function band(s, rate, lo, hi) {
  let inBand = 0, all = 0;
  const N = 512;
  for (let s0 = 0; s0 + N <= s.length; s0 += N / 2) {
    for (let k = 1; k < N / 2; k++) {
      let re = 0, im = 0;
      for (let i = 0; i < N; i++) {
        const w = (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N)) * s[s0 + i];
        re += w * Math.cos((2 * Math.PI * k * i) / N);
        im -= w * Math.sin((2 * Math.PI * k * i) / N);
      }
      const e = re * re + im * im, hz = (k * rate) / N;
      all += e;
      if (hz >= lo && hz < hi) inBand += e;
    }
  }
  return 10 * Math.log10(inBand / all + 1e-12);
}

test("three candidates: short (well under half a second), soft, no click, one render each", () => {
  assert.deepEqual(Object.keys(ROUND_END_SOUNDS), ["a", "b", "c"]);
  assert.ok(MAX_MS < 500);
  for (const [x, c] of Object.entries(ROUND_END_SOUNDS)) {
    const { samples, rate } = renderRoundEndSound(x);
    const ms = (samples.length / rate) * 1000;
    assert.ok(ms > 100 && ms <= MAX_MS, `${x}: ${ms} ms`);
    assert.ok(c.label && c.metaphor && c.differs, `${x} described`);
    assert.ok(Math.abs(loudnessDb(samples, rate) - (LOUDNESS_DB - SOFT_DB)) < 0.5, `${x} soft: ${loudnessDb(samples, rate)}`);
    assert.ok(peakDb(samples) <= PEAK_CAP_DB, `${x} under the cap`);
    assert.ok(Math.abs(samples[0]) < 1e-3 && Math.abs(samples[samples.length - 1]) < 1e-4, `${x} no click at the ends`);
    assert.deepEqual(renderRoundEndSound(x).samples, samples, `${x} deterministic`);
  }
});

test("a phone speaker carries them: most of the energy above 400 Hz is there, little above 4 kHz", () => {
  for (const x of Object.keys(ROUND_END_SOUNDS)) {
    const { samples, rate } = renderRoundEndSound(x);
    assert.ok(band(samples, rate, 400, 4000) > -10, `${x} mids: ${band(samples, rate, 400, 4000)}`);
    assert.ok(band(samples, rate, 4000, 11025) < -25, `${x} nothing sharp: ${band(samples, rate, 4000, 11025)}`);
  }
});

test("new sounds: none is a palette cue or a round-complete candidate; each unlike the nothing thud", () => {
  for (const x of Object.keys(ROUND_END_SOUNDS)) {
    assert.ok(!PALETTE[cueName(x)]);
    assert.ok(!Object.keys(ROUND_SOUNDS).some((y) => completeName(y) === cueName(x)));
  }
  // The thud is the closest: 80 ms, sliding down. Each candidate is at least twice as long, and
  // softer than it (2 dB under at playback: its trim -2, these -SOFT_DB).
  const thud = renderCue("btn_nothing");
  const thudMs = (thud.samples.length / thud.rate) * 1000;
  for (const x of Object.keys(ROUND_END_SOUNDS)) {
    const { samples, rate } = renderRoundEndSound(x);
    assert.ok((samples.length / rate) * 1000 >= 2 * thudMs, `${x} longer than the thud`);
    assert.ok(loudnessDb(samples, rate) < loudnessDb(thud.samples, thud.rate) + PALETTE.btn_nothing.trimDb, `${x} softer than the thud`);
  }
});

test("the setting: a, b, c or off; default a; anything else is the default", () => {
  assert.equal(SETTING, "roundEndSound");
  assert.equal(DEFAULT, "a");
  assert.deepEqual(CHOICES, ["a", "b", "c", "off"]);
  for (const v of CHOICES) assert.equal(choiceOf(v), v);
  for (const v of [undefined, null, "", "d", "A", 1]) assert.equal(choiceOf(v), "a");
  assert.equal(SYNCED.roundEndSound, "global");
  const py = read("../bridge/app/settings.py");
  assert.match(py, /"roundEndSound": \{"scope": "global", "type": "enum", "values": \["a", "b", "c", "off"\], "default": "a"/);
});

test("the plan: off and muted are silent and leave the thud to the caller; else it plays", () => {
  assert.deepEqual(roundEndPlan({ choice: "off" }), { play: false, which: "off", why: "off", handled: false });
  assert.deepEqual(roundEndPlan({ choice: "b", muted: true }), { play: false, which: "b", why: "muted", handled: false });
  for (const x of ["a", "b", "c"]) assert.deepEqual(roundEndPlan({ choice: x }), { play: true, which: x, why: "", handled: true });
  assert.deepEqual(roundEndPlan({}), { play: true, which: "a", why: "", handled: true });
});

test("playRoundEnd: through the cue player, forced, at once, every press; logged each time", () => {
  const played = [], logs = [];
  const cues = { raw: {}, chime: (name, o) => (played.push([name, o.force]), Promise.resolve()) };
  const log = (ev, d) => logs.push([ev, d]);
  playRoundEnd({ cues, choice: "a", how: "button-step", log });
  playRoundEnd({ cues, choice: "a", how: "button-step", log });
  playRoundEnd({ cues, choice: "c", how: "swipe", log });
  assert.deepEqual(played, [["round_end_a", true], ["round_end_a", true], ["round_end_c", true]]);
  assert.ok(cues.raw.round_end_a.samples.length > 0 && cues.raw.round_end_c);
  playRoundEnd({ cues, choice: "b", muted: true, how: "screen", log });
  playRoundEnd({ cues, choice: "off", how: "screen", log });
  assert.equal(played.length, 3, "muted and off: nothing played");
  assert.deepEqual(logs.map(([ev, d]) => [ev, d.how, d.which, d.played, d.why]), [
    ["rapid-next-at-end", "button-step", "a", true, undefined],
    ["rapid-next-at-end", "button-step", "a", true, undefined],
    ["rapid-next-at-end", "swipe", "c", true, undefined],
    ["rapid-next-at-end", "screen", "b", false, "muted"],
    ["rapid-next-at-end", "screen", "off", false, "off"],
  ]);
});

test("caught up: on, every source read, nowhere to go, no stop, no queue, the stop he is at dealt with", () => {
  const base = { on: true, ready: true, next: false, stops: 0, queue: 0, pending: false };
  assert.deepEqual(roundEndState(base), { next: false, caughtUp: true });
  assert.deepEqual(roundEndState({ ...base, next: true }), { next: true, caughtUp: false });
  for (const k of [{ on: false }, { ready: false }, { stops: 1 }, { queue: 2 }, { pending: true }, { agentRound: true }, { listRound: true }])
    assert.equal(roundEndState({ ...base, ...k }).caughtUp, false, JSON.stringify(k));
  assert.deepEqual(roundEndState({ on: false, next: true }), { next: false, caughtUp: false }, "off: no next-agent button at all");
  assert.equal(leftWhy({ on: false }), "off");
  assert.equal(leftWhy({ on: true, agentRound: true }), "one-agent");
  assert.equal(leftWhy({ on: true, listRound: true }), "list-round");
  assert.equal(leftWhy({ on: true, ready: false }), "reading");
  assert.equal(leftWhy({ on: true }), "waiting");
});

test("wired in: every next path at the end, the bolt's outline, the vacant button, the one green", () => {
  const app = read("app.js");
  assert.match(app, /on\("\.tp-agent", \(\) => \(oneFaceOn\(\) \? oneNextGo\(\) : state\.rapid\?\.on && rapidSkipTarget\(\) \? \(nextMarkRead\("screen"\), rapidSkip\(null, "next"\)\) : void \(nextMarkRead\("screen", nextNoMoveWhy\(\)\), roundEndNext\("screen"\) \|\| pressSounds\.nothing/);
  assert.match(app, /if \(p\.why === "round-nobody-waiting"\) \{ const e = roundEndPress\(roundEndNext\("button-step"\)\); if \(e !== "none"\) return e; \}/);
  assert.match(app, /return !p\.passed \? roundEndPress\(roundEndNext\("next-urgent"\)\) : "none";/);
  assert.match(app, /roundEnd: \(how\) => roundEndNext\(how\)/);
  assert.match(app, /if \(how === "swipe"\) roundEndNext\("swipe"\);/);
  assert.match(app, /end: prefs\.get\("roundEndSound", ROUND_END_DEFAULT\), muted: mutedBlocks\(state\.talkMuted\)/); // Dec 10: playNextPress (the done sound when cleared)
  assert.match(app, /roundEndRender\(\{ ready: true, stops: counts\.stops, queue: q\.length \}\);/);
  assert.match(app, /classList\.toggle\("caught-up", now\.caughtUp\)/);
  assert.match(app, /ag\.classList\.toggle\("vacant", v\.agent\.vacant\)/);
  const css = read("styles.css");
  assert.equal(css.match(/--round-caught-up:/g)?.length, 1, "the green defined in one place");
  assert.match(css, /\.rapid-btn\[aria-pressed="true"\]\.caught-up \{ border-color: var\(--round-caught-up\)/);
  assert.match(css, /\.tp-btn\.tp-agent\.vacant \{ visibility: hidden; pointer-events: none; \}/, "its place kept (never display: none)");
  // The round still stays on at its end (rapidComplete): no rapidSet(false) there.
  const complete = app.slice(app.indexOf("function rapidComplete()"), app.indexOf("function renderRapid()"));
  assert.ok(complete.length > 0 && !/rapidSet\(false/.test(complete));
});
