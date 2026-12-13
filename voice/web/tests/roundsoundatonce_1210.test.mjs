// The Lightning round switch sound starts at the moment of the switch, every time (Dec 10, 2026).
// Casey, about 4:35 PM: "the timing for the lightning sound is off. It should trigger the moment
// that you enter a lightning round and the moment that you exit a lightning round. Right now it
// seems like it's delayed until after an action of some sort happens."
// Cause (client log that day): it waited for a gap while a reply played (1.3 to 7.3 s; it sounded
// only when his next press paused the reply).
//   node --test web/tests/roundsoundatonce_1210.test.mjs
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { playRoundToggle, roundSoundGapMs, warmRoundToggle, toggleCueName, TOGGLE_MAX_MS, renderToggleSound } from "../roundsound.js";
import { Cues } from "../cues.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const body = (head) => {
  const i = app.indexOf(head);
  assert.ok(i >= 0, head);
  return app.slice(i, app.indexOf("\n}\n", i));
};

const TRIGGERS = [
  ["tap", true], // the bolt, entering
  ["tap", false], // the bolt, leaving
  ["button", true], // a press mapped to Lightning round (rapidFire), entering
  ["button", false],
  ["button-triple", false], // the triple press in a round
  ["list", true], // started from the open loops list
  ["synced", true], // an agent or another device, on the phone he uses
  ["round-end", false], // the round for one agent ending, with the cleared sound off
];

function clockCues(clock) {
  const started = [];
  return { started, raw: {}, sfx: (name) => (started.push([name, clock()]), 1), chime: () => assert.fail("the switch sound uses its own element (sfx)") };
}

test("every trigger: the sound starts at 0 ms on the switch, also while a reply plays or he talks", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    for (const [how, on] of TRIGGERS) {
      for (const facts of [{}, { speaking: true }, { talking: true }, { speaking: true, talking: true }]) {
        const cues = clockCues(() => Date.now());
        const t0 = Date.now(); // the switch
        const p = playRoundToggle({ cues, on, how, choice: "j", complete: how === "round-end" ? "off" : "h", facts: () => ({ here: true, ...facts }), log: () => {} });
        assert.deepEqual(cues.started, [[toggleCueName("j"), t0]], `${how} ${on ? "on" : "off"} ${JSON.stringify(facts)}`);
        assert.equal(p.play, true);
        assert.equal(p.at, t0, "0 ms after the switch");
        assert.ok(p.ms > 0 && p.ms <= TOGGLE_MAX_MS);
      }
      mock.timers.tick(5000); // nothing was left to play later
    }
  } finally {
    mock.timers.reset();
  }
});

test("no timer is ever set for it, and nothing later plays a second one", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const cues = clockCues(() => Date.now());
    playRoundToggle({ cues, on: true, how: "tap", choice: "j", facts: () => ({ speaking: true }) });
    mock.timers.tick(30000);
    assert.equal(cues.started.length, 1, "one sound per event");
  } finally {
    mock.timers.reset();
  }
});

test("kept: muted silent; the round ending with the cleared sound on plays only that; off silent; a reload silent", () => {
  const c = clockCues(() => 0);
  assert.equal(playRoundToggle({ cues: c, on: true, how: "tap", choice: "j", facts: () => ({ muted: true, speaking: true }) }).why, "muted");
  assert.equal(playRoundToggle({ cues: c, on: false, how: "round-end", choice: "j", complete: "h" }).why, "complete-sound");
  assert.equal(playRoundToggle({ cues: c, on: true, how: "tap", choice: "off" }).why, "off");
  assert.equal(playRoundToggle({ cues: c, on: true, how: "init", choice: "j" }).why, "reload");
  assert.equal(playRoundToggle({ cues: c, on: true, how: "synced", choice: "j", facts: () => ({ here: false }) }).why, "elsewhere");
  assert.deepEqual(c.started, []);
});

test("entering: the first stop's words wait for the sound's end, never longer than the sound", () => {
  const s = { at: 1000, endsAt: 1950, on: true, overSpeech: false };
  assert.equal(roundSoundGapMs(s, 1100, 1100), 850, "queued after the switch: held to the sound's end");
  assert.equal(roundSoundGapMs(s, 1000, 1950), 0, "the sound over: at once");
  assert.equal(roundSoundGapMs(s, 900, 1100), 0, "a clip queued before the switch (a reply going on) is never held");
  assert.equal(roundSoundGapMs({ ...s, overSpeech: true }, 1100, 1100), 0, "a reply playing at the switch goes on underneath");
  assert.equal(roundSoundGapMs({ ...s, on: false }, 1100, 1100), 0, "leaving holds nothing");
  assert.equal(roundSoundGapMs(null, 1100, 1100), 0);
  assert.equal(roundSoundGapMs({ at: 0, endsAt: 99999, on: true }, 10, 10), TOGGLE_MAX_MS, "capped at the longest sound");
});

test("cues.sfx: starts at once on its own element, never the chimes' or the press sounds'", () => {
  const els = [];
  const cues = new Cues({ createAudio: () => { const a = { played: 0, setAttribute() {}, play() { this.played++; return Promise.resolve(); } }; els.push(a); return a; } });
  const name = toggleCueName("j");
  cues.raw[name] = renderToggleSound("j");
  const ms = cues.sfx(name);
  assert.ok(ms > 0);
  assert.equal(cues.sfx.constructor.name, "Function", "synchronous (not async): nothing awaited before play");
  assert.equal(els.length, 1);
  assert.equal(els[0].played, 1, "played in the same call");
  assert.equal(cues.sfxEl, els[0], "its own element");
  assert.equal(cues.fx, null, "the chimes' element untouched");
  assert.equal(cues.tap0, undefined, "the press sounds' elements untouched");
  assert.ok(cues.fxEndsAt >= cues.lastFxAt + ms - 1, "the noise floor skips it");
  assert.equal(cues.sfx("nothing"), 0, "not rendered: nothing");
});

test("warmRoundToggle bakes the playable copy ahead (cues.prime)", () => {
  const primed = [];
  warmRoundToggle({ raw: {}, prime: (n) => primed.push(n) }, "j");
  assert.deepEqual(primed, [toggleCueName("j")]);
});

test("app.js: the sound is the first thing rapidSet does; speechGate holds the first words for it", () => {
  const f = body("function rapidSet(");
  const i = f.indexOf("playRoundToggle(");
  assert.ok(i > 0 && i < f.indexOf("rapidFirstAction("), "before any other work of the switch");
  assert.ok(i < f.indexOf("rapidScan("), "before the backlog scan");
  assert.ok(i < f.indexOf("rapidLiveBegin("), "before the live round's network call");
  assert.match(f, /r\.sound = r\.toggleSound\.ms \? \{ at: r\.toggleSound\.at, endsAt: r\.toggleSound\.at \+ r\.toggleSound\.ms, on, overSpeech \} : null;/);
  const g = body("async function speechGate(");
  const k = g.indexOf("roundSoundGapMs(state.rapid?.sound, item?.queuedAt)");
  assert.ok(k > 0 && k < g.indexOf("speechOwner.claim("), "held before the floor is asked");
  const audio = readFileSync(new URL("../audio.js", import.meta.url), "utf8");
  assert.match(audio, /queuedAt: Date\.now\(\)/, "each queued clip knows when it was queued");
});
