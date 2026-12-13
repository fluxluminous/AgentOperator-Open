// Run: node web/tests/cues.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { encodeWav } from "../audio.js";
import { parseWav, bake, sendingChime, pulsedPad, normalize, Cues, THINKING_SOUNDS, EXTRA_BOOST_DB, CUE_PEAK_MAX_DB, CHIME_BOOST_DB, CUE_NAMES, buttonPress, shush } from "../cues.js";
import { PALETTE, renderCue } from "../palette.js";

let passed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);
test("WAV round trip", () => {
  const pcm = new Float32Array(1600).map((_, i) => Math.sin(i / 7) * 0.5);
  const { samples, rate } = parseWav(encodeWav(pcm, 16000));
  assert.equal(rate, 16000);
  assert.equal(samples.length, 1600);
  assert.ok(Math.abs(samples[100] - pcm[100]) < 1e-3);
});
test("baked level, fade-in and length", () => {
  const src = new Float32Array(1000).fill(1);
  const out = bake(src, 1000, 0.063, { seconds: 3, fadeIn: 1 });
  assert.equal(out.length, 3000);
  assert.equal(out[0], 0);
  assert.ok(Math.abs(out[500] - 0.0315) < 1e-3); // halfway up the fade
  assert.ok(Math.abs(out[2500] - 0.063) < 1e-6); // full level, looped source
});
// Frequency by zero crossings over a slice; tone power at f by Goertzel.
const zcHz = (x, rate) => { let zc = 0; for (let i = 1; i < x.length; i++) if ((x[i - 1] < 0) !== (x[i] < 0)) zc++; return zc / 2 / (x.length / rate); };
const power = (x, rate, f) => { const w = 2 * Math.PI * f / rate; let re = 0, im = 0; for (let i = 0; i < x.length; i++) { re += x[i] * Math.cos(w * i); im -= x[i] * Math.sin(w * i); } return (re * re + im * im) / x.length ** 2; };
const rms = (x) => Math.sqrt(x.reduce((m, v) => m + v * v, 0) / x.length);
test("the sending cue is the palette's whoosh, under the other cues (it repeats for a slow send)", () => {
  const { samples, rate } = sendingChime(22050);
  assert.equal(rate, 22050);
  assert.deepEqual(Array.from(samples), Array.from(renderCue("sending").samples));
  assert.ok(samples.length / rate <= 0.35);
  for (const n of ["listen_start", "cancel", "wake", "send_failed"]) assert.ok(EXTRA_BOOST_DB.sending < EXTRA_BOOST_DB[n], n);
});
test("every palette cue is a chime; the old link names play the new sounds", () => {
  assert.deepEqual(CUE_NAMES, Object.keys(PALETTE));
  for (const n of CUE_NAMES) assert.equal(EXTRA_BOOST_DB[n], PALETTE[n].trimDb, n);
  assert.equal(EXTRA_BOOST_DB.retry, PALETTE.link_down.trimDb);
  assert.equal(EXTRA_BOOST_DB.back, PALETTE.link_up.trimDb);
  // the button branch's names are the palette's designs
  assert.deepEqual(Array.from(buttonPress().samples), Array.from(renderCue("btn_press").samples));
  assert.deepEqual(Array.from(shush().samples), Array.from(renderCue("shh").samples));
});
test("the cue volume moves every cue; no cue ever leaves over the peak cap", () => {
  const c = new Cues({ levelDb: -24, createAudio: () => ({ setAttribute() {} }) });
  const peakDb = (x) => 20 * Math.log10(x.reduce((m, v) => Math.max(m, Math.abs(v)), 0));
  for (const level of [-36, -24, -6]) {
    c.setLevel(level);
    for (const n of CUE_NAMES) {
      const { samples } = renderCue(n);
      const out = bake(samples, 22050, c.cueGain(n, samples));
      assert.ok(peakDb(out) <= CUE_PEAK_MAX_DB + 0.01, `${n} at ${level}`);
      const want = peakDb(samples) + level + CHIME_BOOST_DB + EXTRA_BOOST_DB[n];
      if (want < CUE_PEAK_MAX_DB) assert.ok(Math.abs(peakDb(out) - want) < 0.05, `${n} at ${level}`); // under the cap: exactly the volume
    }
  }
});
test("chime() plays a cue made in code at once, and says when it ends (the noise floor waits)", async () => {
  const played = [];
  const audio = () => ({ setAttribute() {}, play() { played.push(this.src); return Promise.resolve(); } });
  globalThis.URL.createObjectURL ||= () => "blob:x";
  const c = new Cues({ createAudio: audio });
  const t0 = Date.now();
  await c.chime("send_failed", { force: true });
  assert.equal(played.length, 1);
  assert.ok(c.fxEndsAt - c.lastFxAt >= 370 && c.fxEndsAt >= t0, String(c.fxEndsAt - c.lastFxAt));
  await c.chime("retry", { force: true }); // the old name: the lost sound
  assert.equal(played.length, 2);
  c.setEnabled(false);
  await c.chime("cancel");
  assert.equal(played.length, 2); // wait sounds off: only forced cues
});
test("thinking (2026-11-11): the listening pad itself, pulsing at 0.5 Hz, softer; listening steady", () => {
  assert.equal(Object.keys(THINKING_SOUNDS)[0], "tone");
  assert.ok(!THINKING_SOUNDS.ambient); // the steady pad is the listening sound
  assert.equal(new Cues({ createAudio: () => ({ setAttribute() {} }) }).sound, "tone");
  assert.equal(new Cues({ sound: "ambient", createAudio: () => ({ setAttribute() {} }) }).sound, "tone"); // a saved pad pick
  const c = new Cues({ createAudio: () => ({ setAttribute() {} }) });
  const pad = parseWav(readFileSync(new URL("../sounds/ambient.wav", import.meta.url)).buffer);
  const listen = normalize(pad, -20);
  const think = pulsedPad(pad);
  const { rate } = pad;
  const peakOf = (x) => 20 * Math.log10(x.reduce((m, v) => Math.max(m, Math.abs(v)), 0));
  // at the default -24 dB: listening peaks at -44 dBFS, thinking 1 dB under, -45
  assert.ok(Math.abs(peakOf(listen.samples) + 20 * Math.log10(c.gain("chime", "listening")) + 44) < 0.1);
  assert.ok(Math.abs(peakOf(think.samples) + 20 * Math.log10(c.gain("ambient")) + 45) < 0.1);
  assert.ok(EXTRA_BOOST_DB.listening < EXTRA_BOOST_DB.sending); // quieter than the sending chime
  // same pitches: the pad's D2, A2, D3 are there in both, at the same balance (within 1 dB)
  const p = (x, f) => power(x, rate, f);
  const bal = (x) => [73.42, 110, 146.83, 220].map((f) => 10 * Math.log10(p(x, f) / p(x, 185)));
  bal(think.samples).forEach((v, i) => assert.ok(Math.abs(v - bal(listen.samples)[i]) < 1, `${v} ${bal(listen.samples)[i]}`));
  // the pulse: 0.5 Hz, crests at 1 s, 3 s, ... at least 15 dB over the troughs at 0, 2 s, ...;
  // the listening pad stays steady (under 3 dB between the same windows)
  const win = (x, s) => rms(x.slice(Math.round((s - 0.05) * rate), Math.round((s + 0.05) * rate)));
  for (let k = 1; k < 11; k++) {
    assert.ok(20 * Math.log10(win(think.samples, 2 * k + 1) / win(think.samples, 2 * k)) > 15, `pulse ${k}`);
    assert.ok(Math.abs(20 * Math.log10(win(listen.samples, 2 * k + 1) / win(listen.samples, 2 * k))) < 3, `steady ${k}`);
  }
  // seamless: the 24 s pad holds 12 whole pulses and starts at a trough
  assert.equal(think.samples.length, pad.samples.length);
  const tp = think.samples.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  assert.ok(Math.abs(think.samples[think.samples.length - 1] - think.samples[0]) < tp * 0.01);
});
test("lockThinkingGainDb (2026-11-18): the handed pad is the same pad, only louder, never clipped", () => {
  const pad = parseWav(readFileSync(new URL("../sounds/ambient.wav", import.meta.url)).buffer);
  const { rate } = pad;
  const c = new Cues({ createAudio: () => ({ setAttribute() {} }) });
  c.raw.tone = pulsedPad(pad);
  const dec = (b64) => parseWav(Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0)).buffer).samples;
  const peakDb = (x) => 20 * Math.log10(x.reduce((m, v) => Math.max(m, Math.abs(v)), 0));
  const base = dec(c.thinkingWavB64());
  assert.deepEqual(c.lastThinkWav, { gainDb: 0, peakDb: -45 });
  assert.ok(Math.abs(peakDb(base) - -45) < 0.2, `the pad at the default level peaks at -45 dBFS (${peakDb(base)})`);
  const loud = dec(c.thinkingWavB64(24));
  assert.equal(c.lastThinkWav.gainDb, 24);
  assert.equal(loud.length, base.length, "same length: same rhythm and loop");
  // same waveform: correlation about 1, and the ratio is the gain
  let xy = 0, xx = 0, yy = 0;
  for (let i = 0; i < base.length; i++) { xy += base[i] * loud[i]; xx += base[i] * base[i]; yy += loud[i] * loud[i]; }
  const corr = xy / Math.sqrt(xx * yy);
  assert.ok(corr > 0.9999, `normalized waveform unchanged (correlation ${corr})`);
  const ratioDb = 10 * Math.log10(yy / xx);
  assert.ok(Math.abs(ratioDb - 24) < 0.3, `only 24 dB louder (${ratioDb})`);
  assert.ok(Math.abs(peakDb(loud) - -21) < 0.3, `peak -21 dBFS (${peakDb(loud)})`);
  // same fundamental and partial balance (the pad's own partials, D2 up)
  const parts = [73.42, 110, 146.83, 220, 293.66];
  const seg = (x) => x.slice(0, rate * 4);
  const share = (x) => { const p = parts.map((f) => power(seg(x), rate, f)); const t = p.reduce((a, b) => a + b, 0); return p.map((v) => v / t); };
  const sb = share(base), sl = share(loud);
  for (let k = 0; k < parts.length; k++) assert.ok(Math.abs(sb[k] - sl[k]) < 0.01, `partial ${parts[k]} Hz share ${sb[k]} vs ${sl[k]}`);
  assert.equal(sb.indexOf(Math.max(...sb)), sl.indexOf(Math.max(...sl)), "same strongest partial");
  // past the ceiling: held at -12 dBFS peak, no clipping, never quieter than asked within range
  const max = dec(c.thinkingWavB64(60));
  assert.equal(c.lastThinkWav.gainDb, 33);
  assert.ok(peakDb(max) <= -11.9 && peakDb(max) > -12.4, `peak at the -12 dBFS ceiling (${peakDb(max)})`);
  assert.ok(max.every((v) => Math.abs(v) < 0.99), "no sample near full scale");
  // a louder cue level leaves less headroom: the ceiling holds
  c.setLevel(-6);
  dec(c.thinkingWavB64(33));
  assert.ok(c.lastThinkWav.peakDb <= -12 + 1e-9 && c.lastThinkWav.gainDb === 15, JSON.stringify(c.lastThinkWav));
  // bad input is 0 dB; the in-app loop's gain is untouched
  c.setLevel(-24);
  dec(c.thinkingWavB64("x"));
  assert.equal(c.lastThinkWav.gainDb, 0);
  dec(c.thinkingWavB64(-10));
  assert.equal(c.lastThinkWav.gainDb, 0);
  assert.ok(Math.abs(20 * Math.log10(c.gain("ambient")) - -24) < 1e-9);
});
for (const [n, f] of tests) { await f(); passed++; console.log(`ok - ${n}`); }
console.log(`${passed} passed`);
