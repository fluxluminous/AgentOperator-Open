// Lightning round on or off has its own sound: a bolt or thunder, never the bell (Dec 10).
//   node --test web/tests/roundtogglesounds_1210.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  TOGGLE_SOUNDS, TOGGLE_CHOICES, TOGGLE_DEFAULT, TOGGLE_SETTING, TOGGLE_MAX_MS, EXIT_SETTING, EXIT_DEFAULT, EXIT_CHOICES,
  ROUND_SOUNDS, CHOICES, DEFAULT, CREST_MAX_DB, renderToggleSound, renderRoundSound, playRoundToggle, auditionToggle,
  toggleCueName, exitChoice,
} from "../roundsound.js";
import { LOUDNESS_DB, PEAK_CAP_DB, loudnessDb, peakDb } from "../palette.js";
import { SYNCED } from "../settings.js";
import { toggleRows, mountToggleList } from "../soundlist.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const py = readFileSync(new URL("../../bridge/app/settings.py", import.meta.url), "utf8");

test("the options: e (reused), i to l new, off; default j", () => {
  assert.equal(TOGGLE_SETTING, "roundToggleSound");
  assert.deepEqual(TOGGLE_CHOICES, ["e", "i", "j", "k", "l", "m", "n", "o", "p", "off"]);
  assert.deepEqual(Object.keys(TOGGLE_SOUNDS), ["e", "i", "j", "k", "l", "m", "n", "o", "p"]);
  assert.equal(TOGGLE_DEFAULT, "j");
  assert.equal(TOGGLE_SOUNDS.e, ROUND_SOUNDS.e, "e is the round-complete candidate e itself");
  for (const [x, c] of Object.entries(TOGGLE_SOUNDS)) assert.ok(c.label && c.metaphor && c.bolt, `${x} a described bolt`);
});

test("the round-cleared sound is untouched: roundCompleteSound keeps a to h, h keeps its bell", () => {
  assert.deepEqual(CHOICES, ["a", "b", "c", "d", "e", "f", "g", "h", "off"]);
  assert.equal(DEFAULT, "off");
  assert.match(ROUND_SOUNDS.h.build.toString(), /tone\(o, r, \{ at: 0\.42, dur: 0\.93, f0: C6/);
});

test("no bell, chime or note in any switch option: noise only (crack and rumble), no tone", () => {
  for (const [x, c] of Object.entries(TOGGLE_SOUNDS)) {
    const src = c.build.toString();
    assert.ok(!/\btone\(|\barc\(/.test(src), `${x} has no tone or buzz`);
    assert.match(src, /crack\(|rumble\(/, `${x} is thunder`);
  }
});

test("j is h's crack and thunder with the bell taken off", () => {
  const raw = (c) => {
    const o = new Float32Array(Math.round(0.4 * 22050));
    c.build(o, 22050);
    return o;
  };
  // the first 0.4 s (the bell starts at 0.42 s): the same samples
  const a = raw(TOGGLE_SOUNDS.j), b = raw(ROUND_SOUNDS.h);
  let d = 0, e = 0;
  for (let i = 0; i < a.length; i++) (d += (a[i] - b[i]) ** 2), (e += b[i] ** 2);
  assert.ok(d / e < 1e-6, `same crack and rumble: ${d / e}`);
  assert.ok(TOGGLE_SOUNDS.j.ms < ROUND_SOUNDS.h.ms, "shorter: no bell ringing out");
});

test("each short, at the bolts' loudness and peak allowance, silent at both ends, the lower exit too", () => {
  for (const x of Object.keys(TOGGLE_SOUNDS)) {
    for (const lower of [false, true]) {
      const { samples, rate } = renderToggleSound(x, { lower });
      const ms = (samples.length / rate) * 1000;
      const trim = TOGGLE_SOUNDS[x].trimDb || 0;
      const tag = `${x}${lower ? " lower" : ""}`;
      assert.ok(ms >= 300 && ms <= TOGGLE_MAX_MS, `${tag}: ${ms} ms`);
      assert.ok(Math.abs(loudnessDb(samples, rate) - (LOUDNESS_DB + trim)) < 0.5, `${tag} loudness ${loudnessDb(samples, rate)}`);
      assert.ok(peakDb(samples) <= LOUDNESS_DB + CREST_MAX_DB + trim + 0.01, `${tag} peak ${peakDb(samples)}`);
      assert.ok(peakDb(samples) <= PEAK_CAP_DB, `${tag} under the cap`);
      assert.ok(Math.abs(samples[0]) < 1e-3 && Math.abs(samples[samples.length - 1]) < 1e-4, `${tag} no click at the ends`);
      assert.deepEqual(renderToggleSound(x, { lower }).samples, samples, `${tag} deterministic`);
    }
  }
  assert.ok(TOGGLE_MAX_MS <= 1200);
  assert.ok((TOGGLE_SOUNDS.k.trimDb || 0) <= 0, "a trim only ever softens");
});

test("the lower exit is longer (slowed, so lower) and off by default", () => {
  assert.equal(EXIT_SETTING, "roundToggleExit");
  assert.deepEqual(EXIT_CHOICES, ["same", "lower"]);
  assert.equal(EXIT_DEFAULT, "same");
  assert.equal(exitChoice(undefined), "same");
  const n = renderToggleSound("i").samples.length, m = renderToggleSound("i", { lower: true }).samples.length;
  assert.ok(m > n * 1.15, "slowed about three semitones");
});

function fakeCues() {
  const played = [];
  return { played, raw: {}, chime: (name, o) => (played.push([name, o]), Promise.resolve()) };
}

test("enter and exit play the switch sound; the lower exit only when chosen and only on exit", () => {
  const c = fakeCues();
  playRoundToggle({ cues: c, on: true, how: "tap", choice: "i", complete: "h", exit: "lower" });
  playRoundToggle({ cues: c, on: false, how: "button-triple", choice: "i", complete: "h", exit: "lower" });
  playRoundToggle({ cues: c, on: false, how: "button", choice: "i", complete: "h" });
  assert.deepEqual(c.played.map(([n]) => n), [toggleCueName("i"), toggleCueName("i", true), toggleCueName("i")]);
  assert.ok(c.played.every(([, o]) => o.force), "forced past the wait-sounds switch, as the other round sounds");
  assert.ok(!c.played.some(([n]) => n.startsWith("round_complete_")), "never the round-cleared sound on a switch");
});

test("cleared and off at once (the round for one agent ends): only the round-cleared sound", () => {
  const c = fakeCues();
  const logs = [];
  const p = playRoundToggle({ cues: c, on: false, how: "round-end", choice: "j", complete: "h", log: (ev, d) => logs.push(d) });
  assert.equal(p.play, false);
  assert.equal(p.why, "complete-sound");
  assert.deepEqual(c.played, []);
  // app.js: rapidComplete (the cleared sound) runs before rapidSet(false, "round-end")
  const i = app.indexOf('rapidComplete(); // the existing completion');
  assert.ok(i > 0 && app.indexOf('rapidSet(false, "round-end")', i) > i);
});

test("auditionToggle plays one option at once, through the cue player", () => {
  const c = fakeCues();
  assert.equal(auditionToggle(c, "k"), toggleCueName("k"));
  assert.equal(auditionToggle(c, "off"), "");
  assert.equal(auditionToggle(c, "h"), "", "the bell sound is not a switch option");
  assert.deepEqual(c.played, [[toggleCueName("k"), { force: true }]]);
});

test("the settings are synced and in the bridge's schema, so an agent can set them", () => {
  assert.equal(SYNCED.roundToggleSound, "global");
  assert.equal(SYNCED.roundToggleExit, "global");
  assert.match(py, /"roundToggleSound": \{"scope": "global", "type": "enum", "values": \["e", "i", "j", "k", "l", "m", "n", "o", "p", "off"\], "default": "j"/);
  assert.match(py, /"roundToggleExit": \{"scope": "global", "type": "enum", "values": \["same", "lower"\], "default": "same"/);
});

test("app.js: rapidSet plays roundToggleSound; rapidComplete still plays roundCompleteSound", () => {
  const at = app.indexOf("function rapidSet(");
  const f = app.slice(at, app.indexOf("\n}\n", at));
  assert.match(f, /playRoundToggle\(\{ cues, on, how: why, choice: prefs\.get\("roundToggleSound", ROUND_TOGGLE_DEFAULT\), complete: prefs\.get\("roundCompleteSound", ROUND_SOUND_DEFAULT\), exit: prefs\.get\("roundToggleExit", ROUND_EXIT_DEFAULT\)/);
  const c = app.indexOf("function rapidComplete(");
  assert.match(app.slice(c, app.indexOf("\n}\n", c)), /playRoundComplete\(\{ cues, choice: prefs\.get\("roundCompleteSound", ROUND_SOUND_DEFAULT\)/);
  assert.match(app, /warmRoundToggle\(cues, prefs\.get\("roundToggleSound", ROUND_TOGGLE_DEFAULT\), prefs\.get\("roundToggleExit", ROUND_EXIT_DEFAULT\)\), 4000\)/);
  assert.match(app, /keys\.includes\("roundToggleSound"\)/, "an agent's change redraws Settings and renders ahead");
});

test("Settings > Sounds: each option with Play and Use, the one in use marked, the cleared sound beside them", () => {
  const rows = toggleRows("k", "h");
  assert.deepEqual(rows.map((r) => r.value), ["e", "i", "j", "k", "l", "m", "n", "o", "p", "off", "cleared"]);
  assert.deepEqual(rows.filter((r) => r.inUse).map((r) => r.value), ["k"]);
  assert.equal(rows.find((r) => r.value === "off").play, false, "off has nothing to play");
  assert.ok(rows.at(-1).reference && /Crack, rumble, ping/.test(rows.at(-1).label));
  assert.deepEqual(toggleRows(undefined, "off").map((r) => r.value), ["e", "i", "j", "k", "l", "m", "n", "o", "p", "off"], "no cleared row when it is off");
  assert.ok(toggleRows(undefined).find((r) => r.value === "j").inUse, "unset: j in use");

  // a tiny DOM: the buttons call play and use with the option's value
  const mk = (tag) => {
    const el = { tag, children: [], dataset: {}, attrs: {}, on: {}, disabled: false, textContent: "" };
    el.append = (...c) => el.children.push(...c);
    el.setAttribute = (k, v) => (el.attrs[k] = v);
    el.addEventListener = (k, fn) => (el.on[k] = fn);
    return el;
  };
  const doc = { createElement: mk };
  const root = mk("div");
  const played = [], used = [];
  mountToggleList(root, { current: "j", complete: "h", play: (v) => played.push(v), use: (v) => used.push(v), doc });
  const row = (v) => root.children.find((r) => r.dataset.toggle === v);
  const btn = (v, text) => row(v).children.find((c) => c.tag === "button" && c.textContent === text);
  btn("i", "Play").on.click();
  btn("l", "Use").on.click();
  btn("cleared", "Play").on.click();
  assert.deepEqual(played, ["i", "cleared"]);
  assert.deepEqual(used, ["l"]);
  assert.equal(btn("j", "In use").disabled, true);
  assert.ok(!row("cleared").children.some((c) => c.textContent === "Use"), "the cleared sound is not chosen here");
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /<div id="roundToggleList" class="sound-list"><\/div>/);
});
