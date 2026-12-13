// roundsound.js: Lightning round complete is a sound, not a spoken line (H-023). Casey, Dec 6,
// about 2:50 AM: [the owner's words, omitted]
//
// 
//   node --test web/tests/roundsound.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ROUND_SOUNDS, CHOICES, DEFAULT, SETTING, MIN_MS, MAX_MS, BOLTS, BOLT_MIN_MS, BOLT_MAX_MS, CREST_MAX_DB, renderRoundSound, roundCompletePlan, playRoundComplete, choiceOf, cueName, WAIT_MS, RETRY_MS } from "../roundsound.js";
import { LOUDNESS_DB, PEAK_CAP_DB, RATE, loudnessDb, peakDb, PALETTE } from "../palette.js";
import { Cues } from "../cues.js";
import { SYNCED } from "../settings.js";

test("eight candidates, each 0.5 to 1.4 s, at the cues' loudness, silent at both ends", () => {
  assert.deepEqual(Object.keys(ROUND_SOUNDS), ["a", "b", "c", "d", "e", "f", "g", "h"]);
  for (const [x, c] of Object.entries(ROUND_SOUNDS)) {
    const { samples, rate } = renderRoundSound(x);
    const ms = (samples.length / rate) * 1000;
    assert.ok(ms >= MIN_MS && ms <= MAX_MS, `${x}: ${ms} ms`);
    assert.ok(c.label && c.metaphor, `${x} described`);
    assert.ok(Math.abs(loudnessDb(samples, rate) - LOUDNESS_DB) < 0.5 || peakDb(samples) > PEAK_CAP_DB - 0.1, `${x} at the common loudness`);
    assert.ok(peakDb(samples) <= PEAK_CAP_DB + 0.01, `${x} under the peak cap`);
    assert.ok(Math.abs(samples[0]) < 1e-3 && Math.abs(samples[samples.length - 1]) < 1e-4, `${x} no click at the ends`);
    assert.deepEqual(renderRoundSound(x).samples, samples, `${x} one deterministic render`);
  }
  // not a palette cue: the palette's cues stay under the speech detector's 400 ms
  for (const x of Object.keys(ROUND_SOUNDS)) assert.ok(!PALETTE[cueName(x)]);
});

// Dec 6, about 11 AM, on hearing a to d: "None of them sound like a lightning bolt."
test("e to h: a lightning bolt, 0.6 to 1.4 s, loudness matched, peak limited, no sub-bass, no click", () => {
  assert.deepEqual(BOLTS, ["e", "f", "g", "h"]);
  // energy share (dB) of lo..hi Hz over the whole sound: a plain DFT on Hann-windowed 1024-sample blocks
  const band = (s, rate, lo, hi) => {
    let inBand = 0, all = 0;
    for (let s0 = 0; s0 + 1024 <= s.length; s0 += 512) {
      for (let k = 1; k < 512; k++) {
        let re = 0, im = 0;
        for (let i = 0; i < 1024; i++) {
          const w = (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / 1024)) * s[s0 + i];
          re += w * Math.cos((2 * Math.PI * k * i) / 1024);
          im -= w * Math.sin((2 * Math.PI * k * i) / 1024);
        }
        const e = re * re + im * im, hz = (k * rate) / 1024;
        all += e;
        if (hz >= lo && hz < hi) inBand += e;
      }
    }
    return 10 * Math.log10(inBand / all + 1e-12);
  };
  for (const x of BOLTS) {
    const c = ROUND_SOUNDS[x];
    assert.ok(c.bolt && c.label && c.metaphor, `${x} a described bolt`);
    const { samples, rate } = renderRoundSound(x);
    const ms = (samples.length / rate) * 1000;
    assert.ok(ms >= BOLT_MIN_MS && ms <= BOLT_MAX_MS, `${x}: ${ms} ms`);
    assert.ok(Math.abs(loudnessDb(samples, rate) - LOUDNESS_DB) < 0.5, `${x} at the cues' loudness: ${loudnessDb(samples, rate)}`);
    assert.ok(peakDb(samples) <= LOUDNESS_DB + CREST_MAX_DB + 0.01, `${x} peak limited: ${peakDb(samples)}`);
    assert.ok(peakDb(samples) <= PEAK_CAP_DB, `${x} under the cap`);
    // a 1 ms rise from silence: no click
    assert.ok(Math.abs(samples[0]) < 1e-6 && Math.abs(samples[5]) < 0.3 * Math.pow(10, (LOUDNESS_DB + CREST_MAX_DB) / 20), `${x} soft start`);
    assert.ok(Math.abs(samples[samples.length - 1]) < 1e-4, `${x} soft end`);
    assert.ok(band(samples, rate, 0, 40) < -30, `${x} nothing under 40 Hz`);
    assert.ok(band(samples, rate, 150, 400) > -15, `${x} a rumble a phone speaker can carry (150 to 400 Hz)`);
    // the strike leads: the loudest 25 ms is in the first 120 ms (g: its second crack)
    const h = Math.round(0.025 * rate);
    let best = 0, at = 0;
    for (let i = 0; i + h <= samples.length; i += h) {
      let e = 0;
      for (let j = i; j < i + h; j++) e += samples[j] * samples[j];
      if (e > best) [best, at] = [e, i / rate];
    }
    assert.ok(at < 0.12, `${x} the crack leads: loudest at ${at} s`);
  }
});

test("the plan: default off, the setting honoured, muted silent, never into a talk or over speech", () => {
  assert.equal(DEFAULT, "off", "Dec 6: not just yet");
  assert.deepEqual(CHOICES, ["a", "b", "c", "d", "e", "f", "g", "h", "off"]);
  for (const x of BOLTS) assert.deepEqual(roundCompletePlan({ choice: x }), { play: true, which: x, why: "" });
  assert.deepEqual(roundCompletePlan({}), { play: false, which: "off", why: "off" });
  assert.deepEqual(roundCompletePlan({ choice: "a" }), { play: true, which: "a", why: "" });
  assert.deepEqual(roundCompletePlan({ choice: "c" }), { play: true, which: "c", why: "" });
  assert.equal(roundCompletePlan({ choice: "nonsense" }).which, "off");
  assert.equal(choiceOf(undefined), "off");
  assert.deepEqual(roundCompletePlan({ choice: "off" }), { play: false, which: "off", why: "off" });
  assert.deepEqual(roundCompletePlan({ choice: "b", muted: true }), { play: false, which: "b", why: "muted" });
  assert.equal(roundCompletePlan({ choice: "a", talking: true }).why, "talking");
  assert.equal(roundCompletePlan({ choice: "a", speaking: true }).why, "speaking");
});

function fakeCues() {
  const played = [];
  return { played, raw: {}, chime(name, opts) { played.push({ name, opts, len: this.raw[name]?.samples.length }); return Promise.resolve(); } };
}

test("playRoundComplete: the chosen sound through the cue player, logged; muted means silent", () => {
  const logs = [];
  const log = (ev, f) => logs.push({ ev, ...f });
  let cues = fakeCues();
  playRoundComplete({ cues, choice: undefined, log });
  assert.equal(cues.played.length, 0, "default off: nothing");
  assert.deepEqual([logs.at(-1).played, logs.at(-1).why], [false, "off"]);
  playRoundComplete({ cues, choice: "a", log });
  assert.deepEqual(cues.played.map((p) => p.name), ["round_complete_a"]);
  assert.equal(cues.played[0].opts.force, true, "a replaced spoken line: the wait-sounds switch does not silence it");
  assert.equal(cues.played[0].len, renderRoundSound("a").samples.length);
  assert.deepEqual(logs.at(-1), { ev: "round-complete-sound", which: "a", played: true, why: "", waitedMs: logs.at(-1).waitedMs });

  cues = fakeCues();
  playRoundComplete({ cues, choice: "d", log });
  assert.deepEqual(cues.played.map((p) => p.name), ["round_complete_d"]);

  for (const [facts, why] of [[{ muted: true }, "muted"], [{ stale: true }, "stale"]]) {
    cues = fakeCues();
    playRoundComplete({ cues, choice: "b", facts: () => facts, log, timer: () => assert.fail("no wait") });
    assert.equal(cues.played.length, 0, JSON.stringify(facts));
    assert.deepEqual([logs.at(-1).played, logs.at(-1).why], [false, why]);
  }
  cues = fakeCues();
  playRoundComplete({ cues, choice: "off", log, timer: () => assert.fail("no wait") });
  assert.equal(cues.played.length, 0);
  assert.equal(logs.at(-1).why, "off");
});

test("it waits for a gap: never into his talk or over speech, gives up after WAIT_MS, drops a stale completion", () => {
  const run = (seq, { wait = WAIT_MS } = {}) => {
    const logs = [];
    const cues = fakeCues();
    const timers = [];
    let t = 0;
    let k = 0;
    playRoundComplete({ cues, choice: "c", facts: () => seq[Math.min(k++, seq.length - 1)], log: (ev, f) => logs.push(f), wait, timer: (fn, ms) => timers.push([fn, ms]), now: () => t });
    while (timers.length) {
      const [fn, ms] = timers.shift();
      t += ms;
      fn();
    }
    return { played: cues.played.map((p) => p.name), logs };
  };
  let r = run([{ speaking: true }, { speaking: true }, {}]);
  assert.deepEqual(r.played, ["round_complete_c"], "played once the reply there ended");
  assert.deepEqual(r.logs, [{ which: "c", played: true, why: "", waitedMs: 2 * RETRY_MS }], "logged once");
  r = run([{ talking: true }, {}]);
  assert.deepEqual(r.played, ["round_complete_c"], "after his talk");
  r = run([{ speaking: true }, { stale: true }]);
  assert.deepEqual(r.played, [], "a new item came meanwhile: the round goes on, no sound");
  assert.equal(r.logs[0].why, "stale");
  r = run([{ speaking: true }], { wait: 1000 });
  assert.deepEqual(r.played, []);
  assert.equal(r.logs.length, 1);
  assert.equal(r.logs[0].why, "speaking", "gave up");
  r = run([{ speaking: true }, { muted: true }]);
  assert.deepEqual(r.played, [], "muted meanwhile: silent");
});

test("the real cue player plays it at the cue volume, like the other cues, and marks its frames", async () => {
  const els = [];
  const createAudio = () => {
    const a = { setAttribute() {}, play() { a.playing = a.src; return Promise.resolve(); }, pause() {}, volume: 1 };
    els.push(a);
    return a;
  };
  const cues = new Cues({ enabled: false, levelDb: -24, createAudio }); // wait sounds off: it still plays
  const t0 = Date.now();
  playRoundComplete({ cues, choice: "a" });
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(els.some((a) => a.playing && String(a.playing).startsWith("blob:")), "played on the fx element");
  const name = cueName("a");
  const ms = (cues.raw[name].samples.length / RATE) * 1000;
  assert.ok(cues.fxEndsAt - t0 >= ms - 5, "the noise floor skips its frames");
  assert.equal(cues.cueGain(name, cues.raw[name].samples).toFixed(6), cues.gain("chime", "typed").toFixed(6), "the same gain as the Done cue (trim 0)");
});

test("the call site: rapidComplete stays where he is, speaks nothing, and plays the chosen sound", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const at = src.indexOf("function rapidComplete(");
  assert.ok(at > 0, "rapidComplete exists");
  const end = src.indexOf("\nfunction ", at);
  const body = src.slice(at, end);
  assert.match(body, /playRoundComplete\(\{ cues, choice: prefs\.get\("roundCompleteSound", ROUND_SOUND_DEFAULT\), facts: \(\) => \(\{ muted: mutedBlocks\(state\.talkMuted\), talking: talkOpen\(\), speaking: queue\.isActive, stale: !r\.on \|\| r\.armed \|\| \(r\.donePressAt \|\| 0\) >= at \}\), log: clog \}\)/); // Dec 10: a next press already sounded this clearing
  assert.ok(!/speak\(|speakSystem\(|RAPID_COMPLETE_LINE/.test(body), "nothing spoken");
  // Casey, Dec 6, about 3:00 AM: [the owner's words, omitted]
  assert.ok(!/selectSession\(|isOperator\(|rapidMove\(/.test(body), "no move to the operator or anywhere");
  assert.match(body, /clog\("rapid-complete", \{ from: state\.activeId, to: null, stayed: state\.activeId, spoken: false \}\)/);
  assert.match(src, /from "\.\/roundsound\.js"/);
});

test("the setting is synced and known to the bridge", () => {
  assert.equal(SETTING, "roundCompleteSound");
  assert.equal(SYNCED[SETTING], "global");
  const py = readFileSync(new URL("../../bridge/app/settings.py", import.meta.url), "utf8");
  assert.match(py, /"roundCompleteSound": \{"scope": "global", "type": "enum", "values": \["a", "b", "c", "d", "e", "f", "g", "h", "off"\], "default": "off"/);
});
